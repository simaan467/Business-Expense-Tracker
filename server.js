const http = require("http");
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

const root = __dirname;
const envPath = path.join(root, ".env");
if (fs.existsSync(envPath)) {
  fs.readFileSync(envPath, "utf8").split(/\r?\n/).forEach(line => {
    const match = line.match(/^([^#=]+)=(.*)$/);
    if (match && !process.env[match[1].trim()]) process.env[match[1].trim()] = match[2].trim();
  });
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  // Release unused application connections well before Neon's compute scales
  // to zero. The next request then opens a clean pooled connection instead of
  // trying to reuse one that the database has suspended.
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 15_000
});
const port = Number(process.env.PORT) || 4173;
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8" };
const bcrypt = require("bcrypt");
const { randomInt, randomUUID, randomBytes, createHash } = require("crypto");
const jwt = require("jsonwebtoken");
const nodemailer = require("nodemailer");
const expenseHelper = require("./expense-helper");
const jwtSecret = process.env.JWT_SECRET;

function isTransientDatabaseError(error) {
  return ["08000", "08001", "08003", "08004", "08006", "08007", "57P01", "57P02", "57P03", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT"].includes(error?.code);
}

function wait(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

// Transactions need a checked-out client. Retry one connection checkout when
// Neon is waking from its normal idle state; never replay an in-progress
// transaction, which could duplicate a write.
async function connectWithRetry() {
  try {
    return await pool.connect();
  } catch (error) {
    if (!isTransientDatabaseError(error)) throw error;
    await wait(400);
    return pool.connect();
  }
}

pool.on("error", error => {
  // An idle client can be closed when Neon suspends. `pg` discards it and a
  // later request obtains a fresh client; logging keeps this observable.
  console.warn("Database idle connection closed; a new connection will be opened on the next request.", error.code || "unknown");
});

async function ensureSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS transactions (
      id text PRIMARY KEY,
      project text NOT NULL,
      member_type text NOT NULL,
      member_name text NOT NULL,
      investor text,
      supervisor text,
      receiver text NOT NULL,
      amount numeric(14,2) NOT NULL,
      bill_name text,
      bill_type text,
      bill_data_url text,
      created_at timestamptz NOT NULL,
      approval_history jsonb NOT NULL DEFAULT '[]'::jsonb
    )
  `);

  // Draft expenses stay here until the project's investors approve them.
  // Keeping them separate ensures pending amounts never affect the ledger total.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pending_transactions (
      id text PRIMARY KEY,
      project text NOT NULL,
      member_type text NOT NULL,
      member_name text NOT NULL,
      investor text,
      supervisor text,
      receiver text NOT NULL,
      details text,
      amount numeric(14,2) NOT NULL,
      bill_name text,
      bill_type text,
      bill_data_url text,
      created_at timestamptz NOT NULL,
      proposer_name text NOT NULL,
      eligible_approvers jsonb NOT NULL DEFAULT '[]'::jsonb,
      approved_by jsonb NOT NULL DEFAULT '[]'::jsonb,
      approval_history jsonb NOT NULL DEFAULT '[]'::jsonb,
      required_approvals integer NOT NULL,
      status text NOT NULL DEFAULT 'pending',
      approved_at timestamptz
    )
  `);
  // These columns are additive so existing hosted databases retain their
  // transaction history while new approvals gain an audit trail.
  await pool.query("ALTER TABLE transactions ADD COLUMN IF NOT EXISTS approval_history jsonb NOT NULL DEFAULT '[]'::jsonb");
  await pool.query("ALTER TABLE pending_transactions ADD COLUMN IF NOT EXISTS approval_history jsonb NOT NULL DEFAULT '[]'::jsonb");
  await pool.query("ALTER TABLE transactions ADD COLUMN IF NOT EXISTS details text");
  await pool.query("ALTER TABLE pending_transactions ADD COLUMN IF NOT EXISTS details text");

  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      mobile TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT DEFAULT 'Investor',
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS project_members (
      mobile text PRIMARY KEY,
      name text NOT NULL,
      role text NOT NULL CHECK (role IN ('Investor', 'Supervisor')),
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS projects (
      id text PRIMARY KEY,
      name text NOT NULL UNIQUE,
      created_at timestamptz NOT NULL
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS project_assignments (
      project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      member_mobile text NOT NULL,
      member_name text NOT NULL,
      role text NOT NULL CHECK (role IN ('Investor', 'Supervisor')),
      PRIMARY KEY (project_id, member_mobile)
    )
  `);
  // Confirmed capital is separate from expenses so the available balance is
  // always derived from approved records.
  await pool.query(`CREATE TABLE IF NOT EXISTS investments (id text PRIMARY KEY, project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE, investor_mobile text NOT NULL, investor_name text NOT NULL, amount numeric(14,2) NOT NULL CHECK (amount > 0), created_at timestamptz NOT NULL DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS pending_investments (id text PRIMARY KEY, project_id text NOT NULL REFERENCES projects(id) ON DELETE CASCADE, investor_mobile text NOT NULL, investor_name text NOT NULL, amount numeric(14,2) NOT NULL CHECK (amount > 0), is_new_investor boolean NOT NULL DEFAULT false, proposer_mobile text NOT NULL, proposer_name text NOT NULL, eligible_approvers jsonb NOT NULL DEFAULT '[]'::jsonb, approved_by jsonb NOT NULL DEFAULT '[]'::jsonb, approval_history jsonb NOT NULL DEFAULT '[]'::jsonb, required_approvals integer NOT NULL, status text NOT NULL DEFAULT 'pending', created_at timestamptz NOT NULL DEFAULT now(), approved_at timestamptz)`);
  await pool.query("ALTER TABLE pending_investments ADD COLUMN IF NOT EXISTS approval_history jsonb NOT NULL DEFAULT '[]'::jsonb");
  await pool.query(`CREATE TABLE IF NOT EXISTS investment_approvals (investment_id text NOT NULL REFERENCES investments(id) ON DELETE CASCADE, approver_name text NOT NULL, approved_at timestamptz NOT NULL, PRIMARY KEY (investment_id, approver_name))`);
  // A deletion is a separate, auditable approval workflow.  The project is
  // removed only once N - 1 of its assigned investors have approved it.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS pending_project_deletions (
      project_id text PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      requested_by_mobile text NOT NULL,
      requested_by_name text NOT NULL,
      approved_by jsonb NOT NULL DEFAULT '[]'::jsonb,
      required_approvals integer NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`CREATE TABLE IF NOT EXISTS pending_transaction_deletions (transaction_id text PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE, project text NOT NULL, requested_by_name text NOT NULL, eligible_approvers jsonb NOT NULL DEFAULT '[]'::jsonb, approved_by jsonb NOT NULL DEFAULT '[]'::jsonb, required_approvals integer NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS password_reset_otps (
      email text PRIMARY KEY REFERENCES users(email) ON DELETE CASCADE,
      otp_hash text NOT NULL,
      expires_at timestamptz NOT NULL
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS refresh_tokens (
      token_hash text PRIMARY KEY,
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  // MCP credentials are per-user, revocable, and stored only as hashes. This
  // avoids a shared service token accidentally exposing every user's projects.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mcp_access_tokens (
      id uuid PRIMARY KEY,
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash text NOT NULL UNIQUE,
      label text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      last_used_at timestamptz,
      revoked_at timestamptz
    )
  `);
  // OAuth records are used only for remote MCP clients. Authorization codes
  // and refresh tokens are stored as hashes, just like the legacy MCP keys.
  await pool.query(`CREATE TABLE IF NOT EXISTS oauth_clients (client_id text PRIMARY KEY, redirect_uris jsonb NOT NULL, metadata jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS oauth_authorization_codes (code_hash text PRIMARY KEY, client_id text NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, redirect_uri text NOT NULL, code_challenge text NOT NULL, resource text NOT NULL, expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (token_hash text PRIMARY KEY, client_id text NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE, resource text NOT NULL, expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`);

  // Perform historical-name synchronization in the database so every app
  // instance applies it whenever a profile name changes.
  await pool.query(`
    CREATE OR REPLACE FUNCTION sync_user_name_history()
    RETURNS trigger AS $$
    BEGIN
      IF NEW.name IS NOT DISTINCT FROM OLD.name THEN RETURN NEW; END IF;
      UPDATE project_members SET name=NEW.name WHERE mobile=NEW.mobile;
      UPDATE project_assignments SET member_name=NEW.name WHERE member_mobile=NEW.mobile;
      UPDATE investments SET investor_name=NEW.name WHERE investor_mobile=NEW.mobile;
      UPDATE pending_investments SET investor_name=NEW.name WHERE investor_mobile=NEW.mobile;
      UPDATE transactions t SET
        member_name=NEW.name,
        investor=CASE WHEN lower(coalesce(investor, ''))=lower(OLD.name) THEN NEW.name ELSE investor END,
        supervisor=CASE WHEN lower(coalesce(supervisor, ''))=lower(OLD.name) THEN NEW.name ELSE supervisor END
      WHERE lower(t.member_name)=lower(OLD.name) AND t.member_type=OLD.role
        AND EXISTS (SELECT 1 FROM projects p JOIN project_assignments a ON a.project_id=p.id WHERE p.name=t.project AND a.member_mobile=NEW.mobile);
      UPDATE pending_transactions t SET
        member_name=NEW.name,
        investor=CASE WHEN lower(coalesce(investor, ''))=lower(OLD.name) THEN NEW.name ELSE investor END,
        supervisor=CASE WHEN lower(coalesce(supervisor, ''))=lower(OLD.name) THEN NEW.name ELSE supervisor END
      WHERE lower(t.member_name)=lower(OLD.name) AND t.member_type=OLD.role
        AND EXISTS (SELECT 1 FROM projects p JOIN project_assignments a ON a.project_id=p.id WHERE p.name=t.project AND a.member_mobile=NEW.mobile);
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
  `);
  await pool.query("DROP TRIGGER IF EXISTS user_name_history_sync ON users");
  await pool.query("CREATE TRIGGER user_name_history_sync AFTER UPDATE OF name ON users FOR EACH ROW EXECUTE FUNCTION sync_user_name_history()");

  // `project_members` is the central investor/supervisor directory. Backfill
  // accounts created before that directory was introduced, so existing users
  // show up without needing to create a new project first.
  await pool.query(`
    INSERT INTO project_members (mobile, name, role)
    SELECT mobile, name, role
    FROM users
    WHERE role IN ('Investor', 'Supervisor')
    ON CONFLICT (mobile) DO UPDATE
      SET name = EXCLUDED.name, role = EXCLUDED.role
  `);

  // Earlier versions stored expense entries but not their parent projects.
  // Recreate those project records from transaction history on startup.
  await pool.query(`
    INSERT INTO projects (id, name, created_at)
    SELECT 'legacy-' || md5(project), project, min(created_at)
    FROM transactions
    WHERE btrim(project) <> ''
    GROUP BY project
    ON CONFLICT (name) DO NOTHING
  `);

  // Recover safely if an earlier request was marked approved just before a
  // process restart. The primary-key conflict makes this promotion idempotent.
  await pool.query(`
    INSERT INTO transactions
      (id, project, member_type, member_name, investor, supervisor, receiver,
       amount, bill_name, bill_type, bill_data_url, created_at, approval_history)
    SELECT id, project, member_type, member_name, investor, supervisor, receiver,
           amount, bill_name, bill_type, bill_data_url, created_at, approval_history
    FROM pending_transactions
    WHERE status = 'approved'
    ON CONFLICT (id) DO NOTHING
  `);
}

function setCorsHeaders(res) {
  if (!res.hasHeader("Access-Control-Allow-Origin")) res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
}
function sendJson(res, status, body) { setCorsHeaders(res); res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(body)); }
function signAccessToken(user) {
  return jwt.sign({ id: user.id, name: user.name, role: user.role, mobile: user.mobile, email: user.email }, jwtSecret, { expiresIn: "8h" });
}
function getPublicBaseUrl(req) {
  const configured = String(process.env.PUBLIC_BASE_URL || "").trim().replace(/\/$/, "");
  if (configured) return configured;
  const protocol = String(req.headers["x-forwarded-proto"] || "http").split(",")[0].trim();
  return `${protocol}://${req.headers.host}`;
}
function getMcpResourceUrl(req) { return `${getPublicBaseUrl(req)}/mcp`; }
function hashOAuthToken(token) { return createHash("sha256").update(token).digest("hex"); }
function oauthError(res, status, error, description) { sendJson(res, status, { error, error_description: description }); }
function sendHtml(res, status, body) { res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }); res.end(body); }
function escapeHtmlText(value) { return String(value || "").replace(/[&<>'\"]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[char]); }
function redirect(res, location) { res.writeHead(302, { Location: location, "Cache-Control": "no-store" }); res.end(); }
function appendAuthorizationResponse(redirectUri, params) { const target = new URL(redirectUri); Object.entries(params).forEach(([key, value]) => { if (value) target.searchParams.set(key, value); }); return target.toString(); }
function isAllowedOAuthRedirectUri(value) {
  // This authorization server is for the EarthNest Claude connector. Do not
  // allow arbitrary clients to register a callback and capture a user's code.
  return ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"].includes(value);
}
function signOAuthAccessToken(user, clientId, resource, issuer) {
  return jwt.sign({ sub: user.id, mobile: user.mobile, name: user.name, role: user.role, client_id: clientId, scope: "mcp", aud: resource }, jwtSecret, { issuer, expiresIn: "1h" });
}
function parseCookies(req) {
  return Object.fromEntries(String(req.headers.cookie || "").split(";").map(part => {
    const separator = part.indexOf("=");
    return separator < 0 ? ["", ""] : [part.slice(0, separator).trim(), decodeURIComponent(part.slice(separator + 1).trim())];
  }));
}
function hashRefreshToken(token) { return createHash("sha256").update(token).digest("hex"); }
function hashMcpToken(token) { return createHash("sha256").update(token).digest("hex"); }
function setRefreshCookie(res, token) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader("Set-Cookie", `refreshToken=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 60 * 60}${secure}`);
}
function clearRefreshCookie(res) { res.setHeader("Set-Cookie", "refreshToken=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0"); }
async function issueRefreshToken(userId) {
  const token = randomBytes(48).toString("base64url");
  await pool.query("insert into refresh_tokens (token_hash,user_id,expires_at) values ($1,$2,now() + interval '30 days')", [hashRefreshToken(token), userId]);
  return token;
}
function getAuthenticatedUser(req) {
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token || !jwtSecret) return null;
  try { return jwt.verify(token, jwtSecret); } catch { return null; }
}
// Remote MCP clients cannot use the browser's short-lived JWT. A dedicated
// bearer token maps to one portal member, so tools inherit app permissions.
async function getMcpUser(req) {
  const suppliedToken = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!suppliedToken) return null;
  // OAuth access tokens are bound to this specific MCP resource. The legacy
  // personal tokens remain valid for existing non-Claude connections.
  try {
    const claims = jwt.verify(suppliedToken, jwtSecret, { issuer: getPublicBaseUrl(req), audience: getMcpResourceUrl(req) });
    if (claims?.sub && claims?.scope?.split(" ").includes("mcp")) {
      const user = await pool.query("select id,name,mobile,role from users where id=$1", [claims.sub]);
      if (user.rows.length) return user.rows[0];
    }
  } catch (_) { /* It may be a legacy opaque MCP token. */ }
  const result = await pool.query("select u.id,u.name,u.mobile,u.role,t.id token_id from mcp_access_tokens t join users u on u.id=t.user_id where t.token_hash=$1 and t.revoked_at is null", [hashMcpToken(suppliedToken)]);
  if (!result.rows.length) return null;
  await pool.query("update mcp_access_tokens set last_used_at=now() where id=$1", [result.rows[0].token_id]);
  return result.rows[0];
}
function mcpResult(id, result) { return { jsonrpc: "2.0", id, result }; }
function mcpError(id, code, message) { return { jsonrpc: "2.0", id: id ?? null, error: { code, message } }; }
function mcpText(value) { return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] }; }
function readForm(req) { return readBody(req).then(body => Object.fromEntries(new URLSearchParams(body))); }
function oauthLoginPage(values, error = "") {
  const hidden = ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "resource"].map(name => `<input type="hidden" name="${name}" value="${escapeHtmlText(values[name])}">`).join("");
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>EarthNest sign in</title><style>body{font-family:system-ui;background:#f5f7f6;margin:0;color:#15261d}.card{max-width:390px;margin:9vh auto;padding:28px;background:#fff;border-radius:12px;box-shadow:0 8px 28px #001a0d20}input,button{box-sizing:border-box;width:100%;padding:11px;margin-top:7px;margin-bottom:15px}button{border:0;border-radius:7px;background:#137a49;color:white;font-weight:700}.error{color:#b42318}</style></head><body><main class="card"><h1>Connect EarthNest</h1><p>Sign in to allow Claude to access only the projects assigned to your account.</p>${error ? `<p class="error">${escapeHtmlText(error)}</p>` : ""}<form method="post" action="/oauth/authorize">${hidden}<label>Mobile number or email<input name="identifier" autocomplete="username" required></label><label>Password<input type="password" name="password" autocomplete="current-password" required></label><button type="submit">Continue</button></form></main></body></html>`;
}
async function getOAuthClient(clientId, redirectUri) {
  const result = await pool.query("select * from oauth_clients where client_id=$1", [clientId]);
  const client = result.rows[0];
  if (!client || !Array.isArray(client.redirect_uris) || !client.redirect_uris.includes(redirectUri)) return null;
  return client;
}
async function issueOAuthTokens(user, clientId, resource, issuer) {
  const refreshToken = randomBytes(48).toString("base64url");
  await pool.query("insert into oauth_refresh_tokens (token_hash,client_id,user_id,resource,expires_at) values ($1,$2,$3,$4,now() + interval '30 days')", [hashOAuthToken(refreshToken), clientId, user.id, resource]);
  return { access_token: signOAuthAccessToken(user, clientId, resource, issuer), token_type: "Bearer", expires_in: 3600, refresh_token: refreshToken, scope: "mcp" };
}
async function handleOAuth(req, res, url) {
  const baseUrl = getPublicBaseUrl(req), resource = getMcpResourceUrl(req);
  if (req.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource") {
    sendJson(res, 200, { resource, authorization_servers: [baseUrl], scopes_supported: ["mcp"] }); return true;
  }
  if (req.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
    sendJson(res, 200, { issuer: baseUrl, authorization_endpoint: `${baseUrl}/oauth/authorize`, token_endpoint: `${baseUrl}/oauth/token`, registration_endpoint: `${baseUrl}/oauth/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], scopes_supported: ["mcp"] }); return true;
  }
  if (req.method === "POST" && url.pathname === "/oauth/register") {
    let metadata; try { metadata = JSON.parse(await readBody(req)); } catch { oauthError(res, 400, "invalid_client_metadata", "Client metadata must be JSON."); return true; }
    const redirectUris = Array.isArray(metadata.redirect_uris) ? metadata.redirect_uris : [];
    if (!redirectUris.length || redirectUris.some(uri => !isAllowedOAuthRedirectUri(uri))) { oauthError(res, 400, "invalid_redirect_uri", "Only Claude's OAuth callback URL is allowed."); return true; }
    const clientId = randomUUID();
    await pool.query("insert into oauth_clients (client_id,redirect_uris,metadata) values ($1,$2::jsonb,$3::jsonb)", [clientId, JSON.stringify(redirectUris), JSON.stringify(metadata)]);
    sendJson(res, 201, { client_id: clientId, redirect_uris: redirectUris, token_endpoint_auth_method: "none" }); return true;
  }
  if (url.pathname === "/oauth/authorize" && req.method === "GET") {
    const values = Object.fromEntries(url.searchParams);
    if (values.response_type !== "code" || values.code_challenge_method !== "S256" || !values.client_id || !values.redirect_uri || !values.state || !values.code_challenge || values.resource !== resource || !await getOAuthClient(values.client_id, values.redirect_uri)) { sendHtml(res, 400, "Invalid OAuth authorization request."); return true; }
    sendHtml(res, 200, oauthLoginPage(values)); return true;
  }
  if (url.pathname === "/oauth/authorize" && req.method === "POST") {
    const values = await readForm(req);
    const client = await getOAuthClient(values.client_id, values.redirect_uri);
    const valid = values.code_challenge_method === "S256" && values.state && values.code_challenge && values.resource === resource && client;
    if (!valid) { sendHtml(res, 400, "Invalid OAuth authorization request."); return true; }
    const identifier = String(values.identifier || "").trim(), password = String(values.password || "");
    const users = await pool.query("select id,name,mobile,role,password_hash from users where lower(email)=lower($1) or mobile=$1", [identifier]);
    const user = users.rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) { sendHtml(res, 401, oauthLoginPage(values, "Invalid sign-in details.")); return true; }
    const code = randomBytes(48).toString("base64url");
    await pool.query("insert into oauth_authorization_codes (code_hash,client_id,user_id,redirect_uri,code_challenge,resource,expires_at) values ($1,$2,$3,$4,$5,$6,now() + interval '5 minutes')", [hashOAuthToken(code), values.client_id, user.id, values.redirect_uri, values.code_challenge, resource]);
    redirect(res, appendAuthorizationResponse(values.redirect_uri, { code, state: values.state, iss: baseUrl })); return true;
  }
  if (url.pathname === "/oauth/token" && req.method === "POST") {
    const form = await readForm(req), grant = form.grant_type;
    if (grant === "authorization_code") {
      const result = await pool.query("delete from oauth_authorization_codes where code_hash=$1 returning *", [hashOAuthToken(form.code)]);
      const code = result.rows[0];
      const challenge = createHash("sha256").update(String(form.code_verifier || "")).digest("base64url");
      if (!code || code.expires_at < new Date() || code.client_id !== form.client_id || code.redirect_uri !== form.redirect_uri || code.code_challenge !== challenge) { oauthError(res, 400, "invalid_grant", "Authorization code is invalid or expired."); return true; }
      const user = (await pool.query("select id,name,mobile,role from users where id=$1", [code.user_id])).rows[0];
      sendJson(res, 200, await issueOAuthTokens(user, code.client_id, code.resource, baseUrl)); return true;
    }
    if (grant === "refresh_token") {
      const result = await pool.query("delete from oauth_refresh_tokens where token_hash=$1 returning *", [hashOAuthToken(form.refresh_token)]);
      const token = result.rows[0];
      if (!token || token.expires_at < new Date() || token.client_id !== form.client_id) { oauthError(res, 400, "invalid_grant", "Refresh token is invalid or expired."); return true; }
      const user = (await pool.query("select id,name,mobile,role from users where id=$1", [token.user_id])).rows[0];
      sendJson(res, 200, await issueOAuthTokens(user, token.client_id, token.resource, baseUrl)); return true;
    }
    oauthError(res, 400, "unsupported_grant_type", "Use authorization_code or refresh_token."); return true;
  }
  return false;
}
const mcpTools = [
  { name: "list_projects", description: "List projects the authenticated portal member can access, including members and total investment.", inputSchema: { type: "object", properties: {} } },
  { name: "list_transactions", description: "List approved expense transactions. Optionally filter by exact project name and an expense keyword; known aliases such as patrol/petrol match each other.", inputSchema: { type: "object", properties: { project: { type: "string" }, keyword: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 100 } } } },
  { name: "list_pending_transactions", description: "List pending expense approvals, optionally for one exact project name.", inputSchema: { type: "object", properties: { project: { type: "string" } } } },
  { name: "get_project_summary", description: "Get investment, approved-expense, balance, and pending-expense totals for one accessible project.", inputSchema: { type: "object", properties: { project: { type: "string" } }, required: ["project"] } },
  { name: "summarize_expenses_by_person", description: "Summarize approved expenses submitted by one person in one accessible project.", inputSchema: { type: "object", properties: { project: { type: "string" }, person: { type: "string" } }, required: ["project", "person"] } },
  { name: "add_expense", description: "Submit a new expense for approval. This never posts directly to the ledger; investors must approve it first.", inputSchema: { type: "object", properties: { project: { type: "string" }, amount: { type: "number", exclusiveMinimum: 0 }, paidTo: { type: "string" }, details: { type: "string" }, date: { type: "string", description: "ISO-8601 date or date-time" } }, required: ["project", "amount", "paidTo", "details", "date"] } },
  { name: "approve_pending_transaction", description: "Approve one eligible pending expense request. Only assigned eligible project investors may approve.", inputSchema: { type: "object", properties: { requestId: { type: "string" } }, required: ["requestId"] } },
  { name: "approve_all_pending_transactions", description: "Approve every pending expense request in one project for which the authenticated user is an eligible investor. It never deletes or denies requests.", inputSchema: { type: "object", properties: { project: { type: "string" } }, required: ["project"] } }
];
async function getMcpProfile(user) {
  const result = await pool.query("select name,mobile,role from users where mobile=$1", [user.mobile]);
  if (!result.rows.length) throw new Error("The MCP user no longer exists in the portal.");
  return result.rows[0];
}
async function approveMcpPendingTransaction(user, requestId) {
  const profile = await getMcpProfile(user);
  if (profile.role !== "Investor") throw new Error("Only an investor can approve an expense request.");
  const client = await connectWithRetry();
  try {
    await client.query("BEGIN");
    const result = await client.query("select * from pending_transactions where id=$1 for update", [requestId]);
    const row = result.rows[0];
    if (!row || row.status !== "pending") throw new Error("Pending expense request not found.");
    const access = await client.query("select 1 from projects p join project_assignments a on a.project_id=p.id where p.name=$1 and a.member_mobile=$2 and a.role='Investor'", [row.project, user.mobile]);
    const eligible = Array.isArray(row.eligible_approvers) ? row.eligible_approvers : [];
    const approvedBy = Array.isArray(row.approved_by) ? row.approved_by : [];
    const approvalHistory = Array.isArray(row.approval_history) ? row.approval_history : [];
    if (!access.rows.length || !eligible.some(member => String(member).toLowerCase() === profile.name.toLowerCase())) throw new Error("This user is not an eligible investor for the request.");
    if (approvedBy.some(member => String(member).toLowerCase() === profile.name.toLowerCase())) throw new Error("This request was already approved by this user.");
    approvedBy.push(profile.name);
    approvalHistory.push({ name: profile.name, approvedAt: new Date().toISOString() });
    const approved = approvedBy.length >= row.required_approvals;
    const updated = await client.query("update pending_transactions set approved_by=$2::jsonb, approval_history=$3::jsonb, status=$4, approved_at=case when $4='approved' then now() else null end where id=$1 returning *", [requestId, JSON.stringify(approvedBy), JSON.stringify(approvalHistory), approved ? "approved" : "pending"]);
    if (approved) await finalizePendingTransaction(client, updated.rows[0]);
    await client.query("COMMIT");
    return { requestId, approved, transaction: toPendingClient(updated.rows[0]) };
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
}
async function addMcpExpense(user, args) {
  const profile = await getMcpProfile(user);
  const project = String(args.project || "").trim(), receiver = expenseHelper.canonicalPaidTo(args.paidTo), details = String(args.details || "").trim(), amount = Number(args.amount);
  const createdAt = new Date(args.date);
  if (!project || !receiver || !details || !Number.isFinite(amount) || amount <= 0 || Number.isNaN(createdAt.getTime())) throw new Error("project, positive amount, paidTo, details, and a valid date are required.");
  const projectAccess = await pool.query("select p.id from projects p join project_assignments a on a.project_id=p.id where p.name=$1 and a.member_mobile=$2", [project, user.mobile]);
  if (!projectAccess.rows.length) throw new Error("Project not found or not assigned to this MCP user.");
  const approvers = await pool.query("select member_name from project_assignments where project_id=$1 and role='Investor' and member_mobile<>$2", [projectAccess.rows[0].id, user.mobile]);
  const eligibleApprovers = approvers.rows.map(row => row.member_name), requiredApprovals = Math.ceil(eligibleApprovers.length / 2), id = randomUUID();
  const client = await connectWithRetry();
  try {
    await client.query("BEGIN");
    await client.query("insert into pending_transactions (id,project,member_type,member_name,investor,supervisor,receiver,details,amount,created_at,proposer_name,eligible_approvers,approved_by,required_approvals,status) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,'[]'::jsonb,$13,$14)", [id, project, profile.role, profile.name, profile.role === "Investor" ? profile.name : "", profile.role === "Supervisor" ? profile.name : "", receiver, details, amount, createdAt.toISOString(), profile.name, JSON.stringify(eligibleApprovers), requiredApprovals, requiredApprovals === 0 ? "approved" : "pending"]);
    const result = await client.query("select * from pending_transactions where id=$1 for update", [id]);
    if (result.rows[0].status === "approved") await finalizePendingTransaction(client, result.rows[0]);
    await client.query("COMMIT");
    return { submitted: true, transaction: toPendingClient(result.rows[0]) };
  } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
}
async function callMcpTool(user, name, args = {}) {
  if (name === "list_projects") {
    const result = await pool.query(`select p.id,p.name,p.created_at,coalesce((select sum(i.amount) from investments i where i.project_id=p.id),0) total_invested,coalesce(json_agg(json_build_object('name',a.member_name,'mobile',a.member_mobile,'role',a.role)) filter (where a.member_mobile is not null),'[]'::json) members from projects p join project_assignments mine on mine.project_id=p.id and mine.member_mobile=$1 left join project_assignments a on a.project_id=p.id group by p.id order by p.created_at asc`, [user.mobile]);
    return result.rows.map(row => ({ id: row.id, name: row.name, createdAt: row.created_at, totalInvested: Number(row.total_invested), members: row.members }));
  }
  const project = String(args.project || "").trim();
  if (name === "list_transactions") {
    const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 100);
    const result = await pool.query(project ? "select t.* from transactions t join projects p on p.name=t.project join project_assignments a on a.project_id=p.id where a.member_mobile=$1 and t.project=$2 order by t.created_at desc limit $3" : "select t.* from transactions t join projects p on p.name=t.project join project_assignments a on a.project_id=p.id where a.member_mobile=$1 order by t.created_at desc limit $2", project ? [user.mobile, project, limit] : [user.mobile, limit]);
    const keyword = String(args.keyword || "").trim();
    return result.rows.map(toClient).filter(transaction => expenseHelper.matchesKeyword(transaction, keyword));
  }
  if (name === "list_pending_transactions") {
    const result = await pool.query(project ? "select pt.* from pending_transactions pt join projects p on p.name=pt.project join project_assignments a on a.project_id=p.id where a.member_mobile=$1 and pt.project=$2 and pt.status='pending' order by pt.created_at desc" : "select pt.* from pending_transactions pt join projects p on p.name=pt.project join project_assignments a on a.project_id=p.id where a.member_mobile=$1 and pt.status='pending' order by pt.created_at desc", project ? [user.mobile, project] : [user.mobile]);
    return result.rows.map(toPendingClient);
  }
  if (name === "get_project_summary") {
    if (!project) throw new Error("project is required.");
    const access = await pool.query("select p.id from projects p join project_assignments a on a.project_id=p.id where p.name=$1 and a.member_mobile=$2", [project, user.mobile]);
    if (!access.rows.length) throw new Error("Project not found or not assigned to this MCP user.");
    const totals = await pool.query("select coalesce((select sum(amount) from investments where project_id=$1),0) invested,coalesce((select sum(amount) from transactions where project=$2),0) spent,coalesce((select sum(amount) from pending_transactions where project=$2 and status='pending'),0) pending_spend", [access.rows[0].id, project]);
    const row = totals.rows[0];
    return { project, totalInvested: Number(row.invested), approvedExpenses: Number(row.spent), availableBalance: Number(row.invested) - Number(row.spent), pendingExpenses: Number(row.pending_spend) };
  }
  if (name === "summarize_expenses_by_person") {
    const person = String(args.person || "").trim();
    if (!project || !person) throw new Error("project and person are required.");
    const result = await pool.query("select count(*) expense_count,coalesce(sum(t.amount),0) total_amount,min(t.created_at) first_expense_at,max(t.created_at) last_expense_at from transactions t join projects p on p.name=t.project join project_assignments a on a.project_id=p.id where a.member_mobile=$1 and t.project=$2 and lower(t.member_name)=lower($3)", [user.mobile, project, person]);
    const row = result.rows[0];
    return { project, person, expenseCount: Number(row.expense_count), totalExpenses: Number(row.total_amount), firstExpenseAt: row.first_expense_at, lastExpenseAt: row.last_expense_at };
  }
  if (name === "add_expense") return addMcpExpense(user, args);
  if (name === "approve_pending_transaction") return approveMcpPendingTransaction(user, String(args.requestId || "").trim());
  if (name === "approve_all_pending_transactions") {
    if (!project) throw new Error("project is required.");
    const profile = await getMcpProfile(user);
    if (profile.role !== "Investor") throw new Error("Only an investor can approve expense requests.");
    const result = await pool.query("select pt.id from pending_transactions pt join projects p on p.name=pt.project join project_assignments a on a.project_id=p.id where pt.project=$1 and pt.status='pending' and a.member_mobile=$2 and a.role='Investor' and exists (select 1 from jsonb_array_elements_text(pt.eligible_approvers) name where lower(name)=lower($3)) and not exists (select 1 from jsonb_array_elements_text(pt.approved_by) name where lower(name)=lower($3)) order by pt.created_at asc", [project, user.mobile, profile.name]);
    const approved = [], failed = [];
    for (const row of result.rows) {
      try { approved.push(await approveMcpPendingTransaction(user, row.id)); }
      catch (error) { failed.push({ requestId: row.id, error: error.message || "Approval failed." }); }
    }
    return { project, eligibleRequestsFound: result.rows.length, approved, failed };
  }
  throw new Error(`Unknown tool: ${name}`);
}
async function handleMcp(req, res) {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); sendJson(res, 405, mcpError(null, -32600, "MCP endpoint accepts POST only.")); return; }
  const user = await getMcpUser(req);
  if (!user) {
    res.setHeader("WWW-Authenticate", `Bearer resource_metadata="${getPublicBaseUrl(req)}/.well-known/oauth-protected-resource", scope="mcp"`);
    sendJson(res, 401, mcpError(null, -32001, "OAuth sign-in is required.")); return;
  }
  let message;
  try { message = JSON.parse(await readBody(req)); } catch { sendJson(res, 400, mcpError(null, -32700, "Invalid JSON.")); return; }
  const { id, method, params = {} } = message;
  if (method === "initialize") { sendJson(res, 200, mcpResult(id, { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "earthnest-developers", version: "1.0.0" } })); return; }
  if (method === "notifications/initialized") { res.writeHead(202); res.end(); return; }
  if (method === "ping") { sendJson(res, 200, mcpResult(id, {})); return; }
  if (method === "tools/list") { sendJson(res, 200, mcpResult(id, { tools: mcpTools })); return; }
  if (method === "tools/call") {
    try { sendJson(res, 200, mcpResult(id, mcpText(await callMcpTool(user, params.name, params.arguments)))); }
    catch (error) { sendJson(res, 200, mcpResult(id, { content: [{ type: "text", text: error.message || "Tool failed." }], isError: true })); }
    return;
  }
  sendJson(res, 404, mcpError(id, -32601, "Method not found."));
}
function canAccessProject(user, projectId) {
  return pool.query("select 1 from project_assignments where project_id=$1 and member_mobile=$2", [projectId, user.mobile]);
}
async function getRegisteredProjectMember(client, member) {
  const mobile = String(member?.mobile || "").trim();
  const role = String(member?.role || "").trim();
  const name = String(member?.name || "").trim();
  if (!name || !mobile || !["Investor", "Supervisor"].includes(role)) {
    throw new Error("Every project member needs name, mobile number, and role.");
  }
  const result = await client.query(
    "select name, mobile, role from users where mobile=$1 and role=$2",
    [mobile, role]
  );
  if (!result.rows.length) {
    throw new Error("Ask this user to register in our portal first.");
  }
  if (result.rows[0].name !== name) {
    throw new Error("This mobile number belongs to a different registered user.");
  }
  return result.rows[0];
}
function createMailTransport() {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) return null;
  return nodemailer.createTransport({ host: process.env.SMTP_HOST, port: Number(process.env.SMTP_PORT) || 587, secure: process.env.SMTP_SECURE === "true", auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } });
}
function readBody(req) { return new Promise((resolve, reject) => { let body = ""; req.on("data", chunk => { body += chunk; if (body.length > 25 * 1024 * 1024) { reject(new Error("The bill image is too large for upload. Please use a smaller photo.")); req.destroy(); } }); req.on("end", () => resolve(body)); req.on("error", reject); }); }
function toClient(row) { return { id: row.id, project: row.project, memberType: row.member_type, memberName: row.member_name, investor: row.investor || "", supervisor: row.supervisor || "", receiver: row.receiver, details: row.details || "", amount: Number(row.amount), billImage: row.bill_data_url ? { name: row.bill_name || "bill.jpg", type: row.bill_type || "image/jpeg", dataUrl: row.bill_data_url } : null, createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at, approvalHistory: Array.isArray(row.approval_history) ? row.approval_history : [] }; }
function toPendingClient(row) {
  return {
    ...toClient(row), proposerName: row.proposer_name,
    eligibleApprovers: Array.isArray(row.eligible_approvers) ? row.eligible_approvers : [],
    approvedBy: Array.isArray(row.approved_by) ? row.approved_by : [],
    requiredApprovals: Number(row.required_approvals), status: row.status,
    approvedAt: row.approved_at instanceof Date ? row.approved_at.toISOString() : row.approved_at || null
  };
}
function toInvestmentClient(row) { return { id: row.id, projectId: row.project_id, investorMobile: row.investor_mobile, investorName: row.investor_name, amount: Number(row.amount), createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at, approvalHistory: Array.isArray(row.approval_history) ? row.approval_history : [] }; }
function toPendingInvestmentClient(row) { return { ...toInvestmentClient(row), isNewInvestor: row.is_new_investor, proposerName: row.proposer_name, eligibleApprovers: Array.isArray(row.eligible_approvers) ? row.eligible_approvers : [], approvedBy: Array.isArray(row.approved_by) ? row.approved_by : [], requiredApprovals: Number(row.required_approvals), status: row.status }; }
async function finalizePendingInvestment(client, row) {
  if (row.is_new_investor) {
    await client.query("insert into project_members (mobile,name,role) values ($1,$2,'Investor') on conflict (mobile) do update set name=excluded.name, role='Investor'", [row.investor_mobile, row.investor_name]);
    await client.query("insert into project_assignments (project_id,member_mobile,member_name,role) values ($1,$2,$3,'Investor') on conflict (project_id,member_mobile) do update set member_name=excluded.member_name, role='Investor'", [row.project_id, row.investor_mobile, row.investor_name]);
  }
  await client.query("insert into investments (id,project_id,investor_mobile,investor_name,amount,created_at) values ($1,$2,$3,$4,$5,$6) on conflict (id) do nothing", [row.id, row.project_id, row.investor_mobile, row.investor_name, row.amount, row.created_at]);
  for (const approval of Array.isArray(row.approval_history) ? row.approval_history : []) {
    if (!approval?.name || !approval?.approvedAt) continue;
    await client.query("insert into investment_approvals (investment_id,approver_name,approved_at) values ($1,$2,$3) on conflict (investment_id,approver_name) do nothing", [row.id, approval.name, approval.approvedAt]);
  }
}
async function saveTransaction(tx, update) {
  const sql = update ? "insert into transactions (id, project, member_type, member_name, investor, supervisor, receiver, amount, bill_name, bill_type, bill_data_url, created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) on conflict (id) do update set project=excluded.project, member_type=excluded.member_type, member_name=excluded.member_name, investor=excluded.investor, supervisor=excluded.supervisor, receiver=excluded.receiver, amount=excluded.amount, bill_name=excluded.bill_name, bill_type=excluded.bill_type, bill_data_url=excluded.bill_data_url, created_at=excluded.created_at" : "insert into transactions (id, project, member_type, member_name, investor, supervisor, receiver, amount, bill_name, bill_type, bill_data_url, created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) on conflict (id) do nothing";
  await pool.query(sql, [tx.id, tx.project, tx.memberType, tx.memberName, tx.investor || "", tx.supervisor || "", tx.receiver, tx.amount, tx.billImage?.name || null, tx.billImage?.type || null, tx.billImage?.dataUrl || null, tx.createdAt || new Date().toISOString()]);
}
async function finalizePendingTransaction(client, row) {
  await client.query(
    "insert into transactions (id, project, member_type, member_name, investor, supervisor, receiver, details, amount, bill_name, bill_type, bill_data_url, created_at, approval_history) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb) on conflict (id) do nothing",
    [row.id, row.project, row.member_type, row.member_name, row.investor || "", row.supervisor || "", row.receiver, row.details || "", row.amount, row.bill_name, row.bill_type, row.bill_data_url, row.created_at, JSON.stringify(Array.isArray(row.approval_history) ? row.approval_history : [])]
  );
}
async function handleApi(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/health") {
    const result = await pool.query("select now() as now");
    sendJson(res, 200, { ok: true, databaseTime: result.rows[0].now });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/auth/refresh") {
    const token = parseCookies(req).refreshToken;
    const tokenHash = token && hashRefreshToken(token);
    const result = tokenHash ? await pool.query("delete from refresh_tokens where token_hash=$1 and expires_at > now() returning user_id", [tokenHash]) : { rows: [] };
    if (!result.rows.length) { clearRefreshCookie(res); sendJson(res, 401, { error: "Your session has expired. Please sign in again." }); return; }
    const userResult = await pool.query("select id,name,email,mobile,role from users where id=$1", [result.rows[0].user_id]);
    if (!userResult.rows.length) { clearRefreshCookie(res); sendJson(res, 401, { error: "Your session has expired. Please sign in again." }); return; }
    const user = userResult.rows[0];
    setRefreshCookie(res, await issueRefreshToken(user.id));
    sendJson(res, 200, { token: signAccessToken(user), user });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/auth/logout") {
    const token = parseCookies(req).refreshToken;
    if (token) await pool.query("delete from refresh_tokens where token_hash=$1", [hashRefreshToken(token)]);
    clearRefreshCookie(res); sendJson(res, 200, { ok: true }); return;
  }
  const isPublicAuthRoute = req.method === "POST" && ["/api/auth/register", "/api/auth/login", "/api/auth/forgot-password", "/api/auth/reset-password"].includes(url.pathname);
  const currentUser = isPublicAuthRoute ? null : getAuthenticatedUser(req);
  if (!isPublicAuthRoute && !currentUser) { sendJson(res, 401, { error: "Please sign in again." }); return; }
  if (req.method === "GET" && url.pathname === "/api/auth/session") {
    sendJson(res, 200, { authenticated: true, user: { id: currentUser.id, name: currentUser.name, role: currentUser.role, mobile: currentUser.mobile, email: currentUser.email } });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/mcp/tokens") {
    const result = await pool.query("select id,label,created_at,last_used_at,revoked_at from mcp_access_tokens where user_id=$1 order by created_at desc", [currentUser.id]);
    sendJson(res, 200, result.rows.map(row => ({ id: row.id, label: row.label, createdAt: row.created_at, lastUsedAt: row.last_used_at, revokedAt: row.revoked_at })));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/mcp/tokens") {
    const { label } = JSON.parse(await readBody(req));
    const tokenLabel = String(label || "").trim();
    if (!tokenLabel || tokenLabel.length > 80) { sendJson(res, 400, { error: "Give this MCP token a label of up to 80 characters." }); return; }
    const token = randomBytes(48).toString("base64url");
    const id = randomUUID();
    await pool.query("insert into mcp_access_tokens (id,user_id,token_hash,label) values ($1,$2,$3,$4)", [id, currentUser.id, hashMcpToken(token), tokenLabel]);
    // This is the only time the raw bearer token is returned. The database
    // stores a hash, so it cannot be recovered later.
    sendJson(res, 201, { id, label: tokenLabel, token });
    return;
  }
  if (req.method === "DELETE" && /^\/api\/mcp\/tokens\/[^/]+$/.test(url.pathname)) {
    const tokenId = decodeURIComponent(url.pathname.split("/")[4]);
    const result = await pool.query("update mcp_access_tokens set revoked_at=now() where id=$1 and user_id=$2 and revoked_at is null returning id", [tokenId, currentUser.id]);
    if (!result.rows.length) { sendJson(res, 404, { error: "Active MCP token not found." }); return; }
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/profile") {
    const { name } = JSON.parse(await readBody(req));
    const updatedName = String(name || "").trim();
    if (updatedName.length < 2 || updatedName.length > 80) { sendJson(res, 400, { error: "Your name must be between 2 and 80 characters." }); return; }

    const client = await connectWithRetry();
    try {
      await client.query("BEGIN");
      const userResult = await client.query("update users set name=$2 where id=$1 returning id,name,email,mobile,role", [currentUser.id, updatedName]);
      if (!userResult.rows.length) { await client.query("ROLLBACK"); sendJson(res, 404, { error: "Your account could not be found." }); return; }
      await client.query("update project_members set name=$2 where mobile=$1", [currentUser.mobile, updatedName]);
      await client.query("update project_assignments set member_name=$2 where member_mobile=$1", [currentUser.mobile, updatedName]);
      // Names are shown in the historical ledgers too. Investments carry the
      // investor's mobile number, so they can be updated exactly. Legacy
      // expense records only contain the actor's name, therefore scope those
      // updates to projects to which this account is assigned.
      await client.query("update investments set investor_name=$2 where investor_mobile=$1", [currentUser.mobile, updatedName]);
      await client.query("update pending_investments set investor_name=$2 where investor_mobile=$1", [currentUser.mobile, updatedName]);
      await client.query(`
        update transactions t set
          member_name=$2,
          investor=case when lower(coalesce(investor, ''))=lower($3) then $2 else investor end,
          supervisor=case when lower(coalesce(supervisor, ''))=lower($3) then $2 else supervisor end
        where lower(t.member_name)=lower($3)
          and t.member_type=$4
          and exists (select 1 from projects p join project_assignments a on a.project_id=p.id where p.name=t.project and a.member_mobile=$1)
      `, [currentUser.mobile, updatedName, currentUser.name, currentUser.role]);
      await client.query(`
        update pending_transactions t set
          member_name=$2,
          investor=case when lower(coalesce(investor, ''))=lower($3) then $2 else investor end,
          supervisor=case when lower(coalesce(supervisor, ''))=lower($3) then $2 else supervisor end
        where lower(t.member_name)=lower($3)
          and t.member_type=$4
          and exists (select 1 from projects p join project_assignments a on a.project_id=p.id where p.name=t.project and a.member_mobile=$1)
      `, [currentUser.mobile, updatedName, currentUser.name, currentUser.role]);
      // Approval records identify people by name. Keep pending requests usable
      // immediately after a profile rename.
      const replacePendingName = `
        update %TABLE% set
          eligible_approvers = (select coalesce(jsonb_agg(case when lower(item #>> '{}')=lower($1) then to_jsonb($2::text) else item end), '[]'::jsonb) from jsonb_array_elements(eligible_approvers) item),
          approved_by = (select coalesce(jsonb_agg(case when lower(item #>> '{}')=lower($1) then to_jsonb($2::text) else item end), '[]'::jsonb) from jsonb_array_elements(approved_by) item)
      `;
      await client.query(replacePendingName.replace("%TABLE%", "pending_transactions"), [currentUser.name, updatedName]);
      await client.query(replacePendingName.replace("%TABLE%", "pending_investments"), [currentUser.name, updatedName]);
      const replaceApprovalHistoryName = `
        update %TABLE% set approval_history =
          (select coalesce(jsonb_agg(case when lower(item->>'name')=lower($1) then jsonb_set(item, '{name}', to_jsonb($2::text)) else item end), '[]'::jsonb)
           from jsonb_array_elements(approval_history) item)
      `;
      await client.query(replaceApprovalHistoryName.replace("%TABLE%", "transactions"), [currentUser.name, updatedName]);
      await client.query(replaceApprovalHistoryName.replace("%TABLE%", "pending_transactions"), [currentUser.name, updatedName]);
      await client.query(replaceApprovalHistoryName.replace("%TABLE%", "pending_investments"), [currentUser.name, updatedName]);
      await client.query("update pending_transactions set proposer_name=$2 where proposer_name=$1", [currentUser.name, updatedName]);
      await client.query("update pending_investments set proposer_name=$2 where proposer_name=$1", [currentUser.name, updatedName]);
      await client.query("update pending_transaction_deletions set requested_by_name=$2 where requested_by_name=$1", [currentUser.name, updatedName]);
      await client.query("update pending_project_deletions set requested_by_name=$2 where requested_by_mobile=$1", [currentUser.mobile, updatedName]);
      await client.query("COMMIT");
      const user = userResult.rows[0];
      sendJson(res, 200, {
        user,
        token: signAccessToken(user)
      });
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    return;
  }
  if (req.method === "GET" && /^\/api\/projects\/[^/]+\/investments$/.test(url.pathname)) {
    const projectId = decodeURIComponent(url.pathname.split("/")[3]);
    const access = await canAccessProject(currentUser, projectId);
    if (!access.rows.length) { sendJson(res, 403, { error: "You are not assigned to this project." }); return; }
    const result = await pool.query("select i.*, coalesce(json_agg(json_build_object('name', ia.approver_name, 'approvedAt', ia.approved_at) order by ia.approved_at) filter (where ia.investment_id is not null), '[]'::json) as approval_history from investments i left join investment_approvals ia on ia.investment_id=i.id where i.project_id=$1 group by i.id order by i.created_at asc", [projectId]);
    sendJson(res, 200, result.rows.map(toInvestmentClient)); return;
  }
  if (req.method === "GET" && /^\/api\/projects\/[^/]+\/pending-investments$/.test(url.pathname)) {
    const projectId = decodeURIComponent(url.pathname.split("/")[3]);
    const access = await canAccessProject(currentUser, projectId);
    if (!access.rows.length) { sendJson(res, 403, { error: "You are not assigned to this project." }); return; }
    const result = await pool.query("select * from pending_investments where project_id=$1 and status='pending' order by created_at asc", [projectId]);
    sendJson(res, 200, result.rows.map(toPendingInvestmentClient)); return;
  }
  if (req.method === "GET" && url.pathname === "/api/approval-notifications") {
    const canApprove = row => {
      const eligible = Array.isArray(row.eligible_approvers) ? row.eligible_approvers : [];
      const approved = Array.isArray(row.approved_by) ? row.approved_by : [];
      const name = currentUser.name.toLowerCase();
      return eligible.some(item => String(item).toLowerCase() === name)
        && !approved.some(item => String(item).toLowerCase() === name);
    };
    const [transactionRequests, investmentRequests, transactionDeletionRequests, projectDeletionRequests] = await Promise.all([
      pool.query("select p.id as project_id, pt.eligible_approvers, pt.approved_by from pending_transactions pt join projects p on p.name=pt.project join project_assignments a on a.project_id=p.id where a.member_mobile=$1 and pt.status='pending'", [currentUser.mobile]),
      pool.query("select p.id as project_id, pi.eligible_approvers, pi.approved_by from pending_investments pi join projects p on p.id=pi.project_id join project_assignments a on a.project_id=p.id where a.member_mobile=$1 and pi.status='pending'", [currentUser.mobile]),
      pool.query("select p.id as project_id, d.eligible_approvers, d.approved_by from pending_transaction_deletions d join projects p on p.name=d.project join project_assignments a on a.project_id=p.id where a.member_mobile=$1", [currentUser.mobile]),
      pool.query("select d.project_id, d.requested_by_mobile, d.approved_by from pending_project_deletions d join project_assignments a on a.project_id=d.project_id where a.member_mobile=$1", [currentUser.mobile])
    ]);
    const counts = new Map();
    [...transactionRequests.rows, ...investmentRequests.rows, ...transactionDeletionRequests.rows].filter(canApprove).forEach(row => {
      counts.set(row.project_id, (counts.get(row.project_id) || 0) + 1);
    });
    projectDeletionRequests.rows
      .filter(row => row.requested_by_mobile !== currentUser.mobile && !(Array.isArray(row.approved_by) ? row.approved_by : []).includes(currentUser.mobile))
      .forEach(row => counts.set(row.project_id, (counts.get(row.project_id) || 0) + 1));
    sendJson(res, 200, Array.from(counts, ([projectId, count]) => ({ projectId, count }))); return;
  }
  if (req.method === "POST" && /^\/api\/projects\/[^/]+\/investment-requests$/.test(url.pathname)) {
    const projectId = decodeURIComponent(url.pathname.split("/")[3]);
    const body = JSON.parse(await readBody(req));
    const name = String(body.name || "").trim(), mobile = String(body.mobile || "").trim(), amount = Number(body.amount);
    const access = await canAccessProject(currentUser, projectId);
    if (!access.rows.length || currentUser.role !== "Investor") { sendJson(res, 403, { error: "Only an assigned investor can submit an investment request." }); return; }
    if (!name || !mobile || !Number.isFinite(amount) || amount <= 0) { sendJson(res, 400, { error: "Investor name, mobile number, and a positive amount are required." }); return; }
    try { await getRegisteredProjectMember(pool, { name, mobile, role: "Investor" }); }
    catch (error) { sendJson(res, 400, { error: error.message }); return; }
    const assigned = await pool.query("select * from project_assignments where project_id=$1 and member_mobile=$2", [projectId, mobile]);
    const isNew = !assigned.rows.length;
    if (!isNew && assigned.rows[0].role !== "Investor") { sendJson(res, 400, { error: "That member is not an investor on this project." }); return; }
    const approvers = await pool.query("select member_name from project_assignments where project_id=$1 and role='Investor' and member_mobile<>$2", [projectId, currentUser.mobile]);
    const eligible = approvers.rows.map(row => row.member_name);
    const required = Math.ceil(eligible.length / 2);
    const id = randomUUID();
    const client = await connectWithRetry();
    try {
      await client.query("BEGIN");
      await client.query("insert into pending_investments (id,project_id,investor_mobile,investor_name,amount,is_new_investor,proposer_mobile,proposer_name,eligible_approvers,required_approvals,status) values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11)", [id, projectId, mobile, name, amount, isNew, currentUser.mobile, currentUser.name, JSON.stringify(eligible), required, required === 0 ? "approved" : "pending"]);
      const result = await client.query("select * from pending_investments where id=$1 for update", [id]);
      if (result.rows[0].status === "approved") await finalizePendingInvestment(client, result.rows[0]);
      await client.query("COMMIT"); sendJson(res, 201, { ok: true, request: toPendingInvestmentClient(result.rows[0]) });
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    return;
  }
  if (req.method === "POST" && /^\/api\/pending-investments\/[^/]+\/approve$/.test(url.pathname)) {
    const id = decodeURIComponent(url.pathname.split("/")[3]);
    const client = await connectWithRetry();
    try {
      await client.query("BEGIN"); const result = await client.query("select * from pending_investments where id=$1 for update", [id]); const row = result.rows[0];
      if (!row || row.status !== "pending") { sendJson(res, 404, { error: "Pending investment request not found." }); await client.query("ROLLBACK"); return; }
      const eligible = Array.isArray(row.eligible_approvers) ? row.eligible_approvers : [], approvedBy = Array.isArray(row.approved_by) ? row.approved_by : [], approvalHistory = Array.isArray(row.approval_history) ? row.approval_history : [];
      const access = await client.query("select 1 from project_assignments where project_id=$1 and member_mobile=$2 and role='Investor'", [row.project_id, currentUser.mobile]);
      if (!access.rows.length || !eligible.some(name => name.toLowerCase() === currentUser.name.toLowerCase()) || approvedBy.some(name => name.toLowerCase() === currentUser.name.toLowerCase())) { sendJson(res, 403, { error: "You cannot approve this investment request." }); await client.query("ROLLBACK"); return; }
      approvedBy.push(currentUser.name); approvalHistory.push({ name: currentUser.name, approvedAt: new Date().toISOString() }); const approved = approvedBy.length >= row.required_approvals;
      const updated = await client.query("update pending_investments set approved_by=$2::jsonb,approval_history=$3::jsonb,status=$4,approved_at=case when $4='approved' then now() else null end where id=$1 returning *", [id, JSON.stringify(approvedBy), JSON.stringify(approvalHistory), approved ? "approved" : "pending"]);
      if (approved) await finalizePendingInvestment(client, updated.rows[0]); await client.query("COMMIT"); sendJson(res, 200, { ok: true, request: toPendingInvestmentClient(updated.rows[0]) });
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    return;
  }
  if (req.method === "POST" && /^\/api\/pending-investments\/[^/]+\/deny$/.test(url.pathname)) {
    const id = decodeURIComponent(url.pathname.split("/")[3]);
    const result = await pool.query("select * from pending_investments where id=$1 and status='pending'", [id]);
    const row = result.rows[0];
    if (!row) { sendJson(res, 404, { error: "Pending investment request not found." }); return; }
    const eligible = Array.isArray(row.eligible_approvers) ? row.eligible_approvers : [];
    const access = await pool.query("select 1 from project_assignments where project_id=$1 and member_mobile=$2 and role='Investor'", [row.project_id, currentUser.mobile]);
    if (!access.rows.length || !eligible.some(name => name.toLowerCase() === currentUser.name.toLowerCase())) { sendJson(res, 403, { error: "Only an eligible project investor can deny this investment request." }); return; }
    await pool.query("delete from pending_investments where id=$1", [id]);
    sendJson(res, 200, { ok: true, denied: true }); return;
  }
  if (req.method === "GET" && url.pathname === "/api/pending-transactions") {
    const project = url.searchParams.get("project");
    if (project) {
      const access = await pool.query("select 1 from projects p join project_assignments a on a.project_id=p.id where p.name=$1 and a.member_mobile=$2", [project, currentUser.mobile]);
      if (!access.rows.length) { sendJson(res, 403, { error: "You are not assigned to this project." }); return; }
    }
    const result = await pool.query(
      project ? "select * from pending_transactions where project=$1 and status='pending' order by created_at asc" : "select pt.* from pending_transactions pt join projects p on p.name=pt.project join project_assignments a on a.project_id=p.id where a.member_mobile=$1 and pt.status='pending' order by pt.created_at asc",
      project ? [project] : [currentUser.mobile]
    );
    sendJson(res, 200, result.rows.map(toPendingClient));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/pending-transaction-deletions") {
    const projectName = String(url.searchParams.get("project") || "");
    const access = await pool.query("select 1 from projects p join project_assignments a on a.project_id=p.id where p.name=$1 and a.member_mobile=$2", [projectName, currentUser.mobile]);
    if (!access.rows.length) { sendJson(res, 403, { error: "You are not assigned to this project." }); return; }
    const result = await pool.query("select d.*, t.receiver, t.member_name, t.amount from pending_transaction_deletions d join transactions t on t.id=d.transaction_id where d.project=$1 order by d.created_at asc", [projectName]);
    sendJson(res, 200, result.rows.map(row => ({
      transactionId: row.transaction_id, receiver: row.receiver, memberName: row.member_name,
      amount: Number(row.amount), createdAt: row.created_at, requestedByName: row.requested_by_name,
      eligibleApprovers: Array.isArray(row.eligible_approvers) ? row.eligible_approvers : [],
      approvedBy: Array.isArray(row.approved_by) ? row.approved_by : [], requiredApprovals: Number(row.required_approvals)
    })));
    return;
  }
  if (req.method === "POST" && /^\/api\/pending-transactions\/[^/]+\/(edit|delete)$/.test(url.pathname)) {
    const [, id, action] = url.pathname.match(/^\/api\/pending-transactions\/([^/]+)\/(edit|delete)$/);
    const body = action === "edit" ? JSON.parse(await readBody(req)) : {};
    const result = await pool.query("select * from pending_transactions where id=$1 and status='pending'", [decodeURIComponent(id)]);
    const row = result.rows[0];
    if (!row) { sendJson(res, 404, { error: "Pending request not found." }); return; }
    if (row.proposer_name.toLowerCase() !== String(currentUser.name).toLowerCase()) { sendJson(res, 403, { error: "Only the sender can change a pending request." }); return; }
    if (action === "delete") { await pool.query("delete from pending_transactions where id=$1", [row.id]); sendJson(res, 200, { ok: true }); return; }
    const tx = body.transaction || {};
    const transactionDate = new Date(tx.createdAt);
    if (!tx.receiver || !Number.isFinite(Number(tx.amount)) || Number(tx.amount) <= 0 || Number.isNaN(transactionDate.getTime())) { sendJson(res, 400, { error: "Recipient, positive amount, and transaction date and time are required." }); return; }
    // Only the person who logged the request can edit it. Keep that same
    // member on the row instead of asking them to pick a name again.
    const memberName = String(tx.memberName || row.member_name || "").trim();
    if (memberName.toLowerCase() !== String(row.member_name).toLowerCase()) { sendJson(res, 400, { error: "A pending request stays with the member who logged it." }); return; }
    const hasNewBill = Boolean(tx.billImage?.dataUrl);
    const billName = hasNewBill ? tx.billImage.name : (tx.clearBillImage ? null : row.bill_name);
    const billType = hasNewBill ? tx.billImage.type : (tx.clearBillImage ? null : row.bill_type);
    const billDataUrl = hasNewBill ? tx.billImage.dataUrl : (tx.clearBillImage ? null : row.bill_data_url);
    const updated = await pool.query(
      "update pending_transactions set receiver=$2,details=$3,amount=$4,bill_name=$5,bill_type=$6,bill_data_url=$7,created_at=$8,approved_by='[]'::jsonb,approval_history='[]'::jsonb,approved_at=null where id=$1 returning *",
      [row.id, expenseHelper.canonicalPaidTo(tx.receiver), String(tx.details || "").trim(), tx.amount, billName, billType, billDataUrl, transactionDate.toISOString()]
    );
    sendJson(res, 200, { ok: true, transaction: toPendingClient(updated.rows[0]) }); return;
  }
  if (req.method === "POST" && /^\/api\/transactions\/[^/]+\/deletion-request$/.test(url.pathname)) {
    const id = decodeURIComponent(url.pathname.split("/")[3]); const txResult = await pool.query("select * from transactions where id=$1", [id]); const tx = txResult.rows[0];
    if (!tx) { sendJson(res, 404, { error: "Transaction not found." }); return; }
    const access = await pool.query("select p.id from projects p join project_assignments a on a.project_id=p.id where p.name=$1 and a.member_mobile=$2", [tx.project, currentUser.mobile]);
    if (!access.rows.length) { sendJson(res, 403, { error: "You are not assigned to this project." }); return; }
    const existing = await pool.query("select 1 from pending_transaction_deletions where transaction_id=$1", [id]);
    if (existing.rows.length) { sendJson(res, 409, { error: "This ledger entry already has a pending deletion request." }); return; }
    const approvers = await pool.query("select member_name from project_assignments where project_id=$1 and role='Investor' and member_mobile<>$2", [access.rows[0].id, currentUser.mobile]); const names = approvers.rows.map(row => row.member_name), required = Math.ceil(names.length / 2);
    const inserted = await pool.query("insert into pending_transaction_deletions (transaction_id,project,requested_by_name,eligible_approvers,required_approvals) values ($1,$2,$3,$4::jsonb,$5) returning *", [id, tx.project, currentUser.name, JSON.stringify(names), required]);
    if (required === 0) {
      await pool.query("delete from transactions where id=$1", [id]);
      // An approved pending row is replayed during server startup recovery.
      // Remove it with the final ledger row so a deleted entry cannot return.
      await pool.query("delete from pending_transactions where id=$1", [id]);
    }
    const request = inserted.rows[0];
    sendJson(res, 201, { ok: true, deleted: required === 0, request: required === 0 ? null : {
      transactionId: request.transaction_id, receiver: tx.receiver, memberName: tx.member_name,
      amount: Number(tx.amount), createdAt: request.created_at, requestedByName: request.requested_by_name,
      eligibleApprovers: Array.isArray(request.eligible_approvers) ? request.eligible_approvers : [],
      approvedBy: Array.isArray(request.approved_by) ? request.approved_by : [], requiredApprovals: Number(request.required_approvals)
    } }); return;
  }
  if (req.method === "POST" && /^\/api\/transactions\/[^/]+\/deletion-request\/approve$/.test(url.pathname)) {
    const id = decodeURIComponent(url.pathname.split("/")[3]); const client = await connectWithRetry();
    try {
      await client.query("BEGIN"); const result = await client.query("select * from pending_transaction_deletions where transaction_id=$1 for update", [id]); const row = result.rows[0];
      if (!row) { sendJson(res, 404, { error: "Deletion request not found." }); await client.query("ROLLBACK"); return; }
      const eligible = Array.isArray(row.eligible_approvers) ? row.eligible_approvers : [], approved = Array.isArray(row.approved_by) ? row.approved_by : [];
      if (!eligible.some(name => name.toLowerCase() === currentUser.name.toLowerCase()) || approved.some(name => name.toLowerCase() === currentUser.name.toLowerCase())) { sendJson(res, 403, { error: "You cannot approve this deletion." }); await client.query("ROLLBACK"); return; }
      approved.push(currentUser.name); const complete = approved.length >= row.required_approvals;
      await client.query("update pending_transaction_deletions set approved_by=$2::jsonb where transaction_id=$1", [id, JSON.stringify(approved)]);
      if (complete) {
        await client.query("delete from transactions where id=$1", [id]);
        // Keep recovery from promoting this already-deleted approved request
        // back into the ledger after a restart.
        await client.query("delete from pending_transactions where id=$1", [id]);
      }
      await client.query("COMMIT"); sendJson(res, 200, { ok: true, deleted: complete });
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    return;
  }
  if (req.method === "POST" && /^\/api\/transactions\/[^/]+\/deletion-request\/deny$/.test(url.pathname)) {
    const id = decodeURIComponent(url.pathname.split("/")[3]);
    const client = await connectWithRetry();
    try {
      await client.query("BEGIN");
      const result = await client.query("select * from pending_transaction_deletions where transaction_id=$1 for update", [id]);
      const request = result.rows[0];
      // Denial is intentionally idempotent. A second click, or a stale card
      // after another member has acted, still has the desired end state: no
      // deletion request remains pending.
      if (!request) { await client.query("COMMIT"); sendJson(res, 200, { ok: true, denied: true, alreadyCleared: true }); return; }
      const eligible = Array.isArray(request.eligible_approvers) ? request.eligible_approvers : [];
      const approved = Array.isArray(request.approved_by) ? request.approved_by : [];
      if (!eligible.some(name => name.toLowerCase() === currentUser.name.toLowerCase())) { sendJson(res, 403, { error: "You cannot deny this deletion." }); await client.query("ROLLBACK"); return; }
      if (approved.some(name => name.toLowerCase() === currentUser.name.toLowerCase())) { sendJson(res, 409, { error: "You have already approved this deletion." }); await client.query("ROLLBACK"); return; }
      await client.query("delete from pending_transaction_deletions where transaction_id=$1", [id]);
      await client.query("COMMIT");
      sendJson(res, 200, { ok: true, denied: true });
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/project-members") {
    const { name, mobile, role } = JSON.parse(await readBody(req));
    const memberName = String(name || "").trim();
    const memberMobile = String(mobile || "").trim();
    if (!memberName || !memberMobile || !["Investor", "Supervisor"].includes(role)) {
      sendJson(res, 400, { error: "Name, mobile number, and role are required." }); return;
    }
    try { await getRegisteredProjectMember(pool, { name: memberName, mobile: memberMobile, role }); }
    catch (error) { sendJson(res, 400, { error: error.message }); return; }
    const existing = await pool.query("select name, role from project_members where mobile=$1", [memberMobile]);
    if (existing.rows.length && (existing.rows[0].name !== memberName || existing.rows[0].role !== role)) {
      sendJson(res, 409, { error: "This mobile number is already assigned to a different member." }); return;
    }
    await pool.query(
      "insert into project_members (mobile, name, role) values ($1,$2,$3) on conflict (mobile) do nothing",
      [memberMobile, memberName, role]
    );
    sendJson(res, 201, { ok: true, member: { name: memberName, mobile: memberMobile, role } });
    return;
  }
  if (req.method === "POST" && /^\/api\/projects\/[^/]+\/members$/.test(url.pathname)) {
    const projectId = decodeURIComponent(url.pathname.split("/")[3]);
    const { name, mobile, role } = JSON.parse(await readBody(req));
    const access = await pool.query("select 1 from project_assignments where project_id=$1 and member_mobile=$2", [projectId, currentUser.mobile]);
    if (!access.rows.length) { sendJson(res, 403, { error: "You are not assigned to this project." }); return; }
    if (!name || !mobile || !["Investor", "Supervisor"].includes(role)) { sendJson(res, 400, { error: "Member name, mobile number, and role are required." }); return; }
    try { await getRegisteredProjectMember(pool, { name, mobile, role }); }
    catch (error) { sendJson(res, 400, { error: error.message }); return; }
    await pool.query("insert into project_members (mobile,name,role) values ($1,$2,$3) on conflict (mobile) do update set name=excluded.name, role=excluded.role", [mobile, name, role]);
    await pool.query("insert into project_assignments (project_id,member_mobile,member_name,role) values ($1,$2,$3,$4) on conflict (project_id,member_mobile) do update set member_name=excluded.member_name, role=excluded.role", [projectId, mobile, name, role]);
    sendJson(res, 201, { ok: true });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/projects") {
    const result = await pool.query(`
      select p.id, p.name, p.created_at,
        coalesce((select sum(i.amount) from investments i where i.project_id=p.id), 0) as total_invested,
        coalesce(json_agg(json_build_object('name', a.member_name, 'mobile', a.member_mobile, 'role', a.role)) filter (where a.member_mobile is not null), '[]'::json) as members
      from projects p join project_assignments mine on mine.project_id=p.id and mine.member_mobile=$1
      left join project_assignments a on a.project_id=p.id
      group by p.id order by p.created_at asc
    `, [currentUser.mobile]);
    sendJson(res, 200, result.rows.map(row => ({
      id: row.id, name: row.name,
      createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
      totalInvested: Number(row.total_invested),
      investorNames: row.members.filter(member => member.role === "Investor").map(member => member.name),
      supervisorNames: row.members.filter(member => member.role === "Supervisor").map(member => member.name),
      members: row.members
    })));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/projects") {
    const { project, members, investments: initialInvestments = [] } = JSON.parse(await readBody(req));
    if (!project?.id || !project?.name || !Array.isArray(members) || !members.length) {
      sendJson(res, 400, { error: "Project details and at least one member are required." }); return;
    }
    const assignedMembers = members.some(member => member?.mobile === currentUser.mobile)
      ? members : [...members, { name: currentUser.name, mobile: currentUser.mobile, role: currentUser.role }];
    try {
      for (const member of assignedMembers) await getRegisteredProjectMember(pool, member);
    } catch (error) { sendJson(res, 400, { error: error.message }); return; }
    const client = await connectWithRetry();
    try {
      await client.query("BEGIN");
      await client.query("insert into projects (id,name,created_at) values ($1,$2,$3) on conflict (id) do update set name=excluded.name", [project.id, project.name, project.createdAt || new Date().toISOString()]);
      for (const member of assignedMembers) {
        await client.query("insert into project_members (mobile,name,role) values ($1,$2,$3) on conflict (mobile) do update set name=excluded.name, role=excluded.role", [member.mobile, member.name, member.role]);
        await client.query("insert into project_assignments (project_id,member_mobile,member_name,role) values ($1,$2,$3,$4) on conflict (project_id,member_mobile) do update set member_name=excluded.member_name, role=excluded.role", [project.id, member.mobile, member.name, member.role]);
      }
      for (const investment of initialInvestments) {
        const amount = Number(investment.amount);
        const investor = assignedMembers.find(member => member.role === "Investor" && member.mobile === investment.mobile);
        if (!investor || !Number.isFinite(amount) || amount <= 0) throw new Error("Every initial investor contribution must have a positive amount.");
        await client.query("insert into investments (id,project_id,investor_mobile,investor_name,amount,created_at) values ($1,$2,$3,$4,$5,$6) on conflict (id) do nothing", [randomUUID(), project.id, investor.mobile, investor.name, amount, project.createdAt || new Date().toISOString()]);
      }
      await client.query("COMMIT");
      sendJson(res, 201, { ok: true });
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/project-deletion-requests") {
    const result = await pool.query(`
      select d.*, p.name as project_name
      from pending_project_deletions d
      join projects p on p.id=d.project_id
      join project_assignments a on a.project_id=p.id and a.member_mobile=$1
      order by d.created_at asc
    `, [currentUser.mobile]);
    sendJson(res, 200, result.rows.map(row => ({
      projectId: row.project_id, projectName: row.project_name,
      requestedByName: row.requested_by_name, requestedByMobile: row.requested_by_mobile,
      approvedBy: Array.isArray(row.approved_by) ? row.approved_by : [],
      requiredApprovals: Number(row.required_approvals), createdAt: row.created_at
    })));
    return;
  }
  if (req.method === "GET" && /^\/api\/projects\/[^/]+\/pending-deletion-requests$/.test(url.pathname)) {
    const projectId = decodeURIComponent(url.pathname.split("/")[3]);
    const access = await canAccessProject(currentUser, projectId);
    if (!access.rows.length) { sendJson(res, 403, { error: "You are not assigned to this project." }); return; }
    const [projectRequest, transactionRequests] = await Promise.all([
      pool.query("select * from pending_project_deletions where project_id=$1", [projectId]),
      pool.query("select d.*, t.receiver, t.member_name, t.amount, t.created_at from pending_transaction_deletions d join transactions t on t.id=d.transaction_id join projects p on p.name=t.project where p.id=$1 order by d.created_at asc", [projectId])
    ]);
    const projectDeletion = projectRequest.rows[0];
    sendJson(res, 200, {
      projectDeletion: projectDeletion ? {
        projectId: projectDeletion.project_id, requestedByName: projectDeletion.requested_by_name,
        requestedByMobile: projectDeletion.requested_by_mobile,
        approvedBy: Array.isArray(projectDeletion.approved_by) ? projectDeletion.approved_by : [],
        requiredApprovals: Number(projectDeletion.required_approvals), createdAt: projectDeletion.created_at
      } : null,
      transactionDeletions: transactionRequests.rows.map(row => ({
        transactionId: row.transaction_id, receiver: row.receiver, memberName: row.member_name,
        amount: Number(row.amount), createdAt: row.created_at, requestedByName: row.requested_by_name,
        eligibleApprovers: Array.isArray(row.eligible_approvers) ? row.eligible_approvers : [],
        approvedBy: Array.isArray(row.approved_by) ? row.approved_by : [], requiredApprovals: Number(row.required_approvals)
      }))
    });
    return;
  }
  if (req.method === "POST" && /^\/api\/projects\/[^/]+\/deletion-request$/.test(url.pathname)) {
    const projectId = decodeURIComponent(url.pathname.split("/")[3]);
    // Project assignments are authoritative. Do not also rely on the role in a
    // login token, which can be stale after a member's role is updated.
    const access = await pool.query("select role from project_assignments where project_id=$1 and member_mobile=$2", [projectId, currentUser.mobile]);
    if (!access.rows.length) { sendJson(res, 403, { error: "Only an assigned project member can request deletion." }); return; }
    const existing = await pool.query("select requested_by_mobile from pending_project_deletions where project_id=$1", [projectId]);
    if (existing.rows.length) {
      sendJson(res, 409, { error: "A project deletion request is already pending approval." });
      return;
    }
    const membersResult = await pool.query("select member_mobile from project_assignments where project_id=$1", [projectId]);
    // Every other assigned project member, regardless of role, must approve.
    const requiredApprovals = Math.max(membersResult.rows.length - 1, 0);
    await pool.query(
      "insert into pending_project_deletions (project_id,requested_by_mobile,requested_by_name,required_approvals) values ($1,$2,$3,$4)",
      [projectId, currentUser.mobile, currentUser.name, requiredApprovals]
    );
    // With one assigned member, N - 1 is zero, so no outside approval is
    // required after the requester has completed the countdown confirmation.
    if (requiredApprovals === 0) {
      const project = await pool.query("select name from projects where id=$1", [projectId]);
      if (project.rows.length) {
        await pool.query("delete from transactions where project=$1", [project.rows[0].name]);
        await pool.query("delete from pending_transactions where project=$1", [project.rows[0].name]);
        await pool.query("delete from projects where id=$1", [projectId]);
      }
      sendJson(res, 201, { ok: true, deleted: true });
      return;
    }
    const request = await pool.query("select * from pending_project_deletions where project_id=$1", [projectId]);
    sendJson(res, 201, { ok: true, request: { projectId, approvedBy: request.rows[0].approved_by, requiredApprovals: Number(request.rows[0].required_approvals) } });
    return;
  }
  if (req.method === "POST" && /^\/api\/projects\/[^/]+\/deletion-request\/approve$/.test(url.pathname)) {
    const projectId = decodeURIComponent(url.pathname.split("/")[3]);
    const client = await connectWithRetry();
    try {
      await client.query("BEGIN");
      const requestResult = await client.query("select * from pending_project_deletions where project_id=$1 for update", [projectId]);
      const request = requestResult.rows[0];
      if (!request) { sendJson(res, 404, { error: "Deletion request not found." }); await client.query("ROLLBACK"); return; }
      const memberAccess = await client.query("select 1 from project_assignments where project_id=$1 and member_mobile=$2", [projectId, currentUser.mobile]);
      if (!memberAccess.rows.length || request.requested_by_mobile === currentUser.mobile) { sendJson(res, 403, { error: "Only another assigned project member can approve deletion." }); await client.query("ROLLBACK"); return; }
      const approvedBy = Array.isArray(request.approved_by) ? request.approved_by : [];
      if (approvedBy.some(mobile => mobile === currentUser.mobile)) { sendJson(res, 409, { error: "You have already approved this deletion." }); await client.query("ROLLBACK"); return; }
      approvedBy.push(currentUser.mobile);
      if (approvedBy.length >= request.required_approvals) {
        const project = await client.query("select name from projects where id=$1", [projectId]);
        if (!project.rows.length) { sendJson(res, 404, { error: "Project not found." }); await client.query("ROLLBACK"); return; }
        await client.query("delete from transactions where project=$1", [project.rows[0].name]);
        await client.query("delete from pending_transactions where project=$1", [project.rows[0].name]);
        await client.query("delete from projects where id=$1", [projectId]);
        await client.query("COMMIT");
        sendJson(res, 200, { ok: true, deleted: true });
        return;
      }
      const updated = await client.query("update pending_project_deletions set approved_by=$2::jsonb where project_id=$1 returning *", [projectId, JSON.stringify(approvedBy)]);
      await client.query("COMMIT");
      sendJson(res, 200, { ok: true, deleted: false, request: { projectId, approvedBy: updated.rows[0].approved_by, requiredApprovals: Number(updated.rows[0].required_approvals) } });
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    return;
  }
  if (req.method === "POST" && /^\/api\/projects\/[^/]+\/deletion-request\/deny$/.test(url.pathname)) {
    const projectId = decodeURIComponent(url.pathname.split("/")[3]);
    const client = await connectWithRetry();
    try {
      await client.query("BEGIN");
      const requestResult = await client.query("select * from pending_project_deletions where project_id=$1 for update", [projectId]);
      const request = requestResult.rows[0];
      // A stale card or a repeated click has the same desired outcome: the
      // request is no longer pending, so report the denial as successful.
      if (!request) { await client.query("COMMIT"); sendJson(res, 200, { ok: true, denied: true, alreadyCleared: true }); return; }
      const memberAccess = await client.query("select 1 from project_assignments where project_id=$1 and member_mobile=$2", [projectId, currentUser.mobile]);
      if (!memberAccess.rows.length || request.requested_by_mobile === currentUser.mobile) { sendJson(res, 403, { error: "Only another assigned project member can deny deletion." }); await client.query("ROLLBACK"); return; }
      await client.query("delete from pending_project_deletions where project_id=$1", [projectId]);
      await client.query("COMMIT");
      sendJson(res, 200, { ok: true, denied: true });
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/pending-transactions") {
    const body = JSON.parse(await readBody(req));
    const tx = body.transaction || {};
    const projectAccess = await pool.query("select p.id from projects p join project_assignments a on a.project_id=p.id where p.name=$1 and a.member_mobile=$2", [tx.project, currentUser.mobile]);
    if (!projectAccess.rows.length) { sendJson(res, 403, { error: "You are not assigned to this project." }); return; }
    const approverResult = await pool.query("select member_name from project_assignments where project_id=$1 and role='Investor' and member_mobile<>$2", [projectAccess.rows[0].id, currentUser.mobile]);
    const investorNames = approverResult.rows.map(row => row.member_name);
    const proposerName = currentUser.name;
    if (!tx.id || !tx.project || !tx.receiver || !Number.isFinite(Number(tx.amount)) || Number(tx.amount) <= 0 || !proposerName) {
      sendJson(res, 400, { error: "A complete transaction and proposer are required." }); return;
    }
    const transactionDate = tx.createdAt ? new Date(tx.createdAt) : new Date();
    if (Number.isNaN(transactionDate.getTime())) {
      sendJson(res, 400, { error: "The transaction date and time is invalid." }); return;
    }
    const eligibleApprovers = investorNames;
    const requiredApprovals = Math.min(Math.ceil(investorNames.length / 2), eligibleApprovers.length);
    const client = await connectWithRetry();
    try {
      await client.query("BEGIN");
      await client.query(
        "insert into pending_transactions (id,project,member_type,member_name,investor,supervisor,receiver,details,amount,bill_name,bill_type,bill_data_url,created_at,proposer_name,eligible_approvers,approved_by,required_approvals,status) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,'[]'::jsonb,$16,$17) on conflict (id) do nothing",
        [tx.id, tx.project, currentUser.role, currentUser.name, currentUser.role === "Investor" ? currentUser.name : "", currentUser.role === "Supervisor" ? currentUser.name : "", expenseHelper.canonicalPaidTo(tx.receiver), String(tx.details || "").trim(), tx.amount, tx.billImage?.name || null, tx.billImage?.type || null, tx.billImage?.dataUrl || null, transactionDate.toISOString(), proposerName, JSON.stringify(eligibleApprovers), requiredApprovals, requiredApprovals === 0 ? "approved" : "pending"]
      );
      const result = await client.query("select * from pending_transactions where id=$1 for update", [tx.id]);
      if (result.rows[0]?.status === "approved") await finalizePendingTransaction(client, result.rows[0]);
      await client.query("COMMIT");
      sendJson(res, 201, { ok: true, transaction: toPendingClient(result.rows[0]) });
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    return;
  }
  if (req.method === "POST" && /^\/api\/pending-transactions\/[^/]+\/approve$/.test(url.pathname)) {
    const id = decodeURIComponent(url.pathname.split("/")[3]);
    const approver = currentUser.name;
    if (!approver) { sendJson(res, 400, { error: "Approver name is required." }); return; }
    const client = await connectWithRetry();
    try {
      await client.query("BEGIN");
      const result = await client.query("select * from pending_transactions where id=$1 for update", [id]);
      const row = result.rows[0];
      if (!row) { sendJson(res, 404, { error: "Pending transaction not found." }); await client.query("ROLLBACK"); return; }
      if (row.status !== "pending") { sendJson(res, 409, { error: "This transaction has already been approved." }); await client.query("ROLLBACK"); return; }
      const eligible = Array.isArray(row.eligible_approvers) ? row.eligible_approvers : [];
      const approvedBy = Array.isArray(row.approved_by) ? row.approved_by : [];
      const approvalHistory = Array.isArray(row.approval_history) ? row.approval_history : [];
      const projectAccess = await client.query("select 1 from projects p join project_assignments a on a.project_id=p.id where p.name=$1 and a.member_mobile=$2 and a.role='Investor'", [row.project, currentUser.mobile]);
      if (!projectAccess.rows.length || !eligible.some(name => name.toLocaleLowerCase() === approver.toLocaleLowerCase())) { sendJson(res, 403, { error: "Only an assigned project investor can approve this transaction." }); await client.query("ROLLBACK"); return; }
      if (approvedBy.some(name => name.toLocaleLowerCase() === approver.toLocaleLowerCase())) { sendJson(res, 409, { error: "You have already approved this transaction." }); await client.query("ROLLBACK"); return; }
      approvedBy.push(approver);
      approvalHistory.push({ name: approver, approvedAt: new Date().toISOString() });
      const approved = approvedBy.length >= row.required_approvals;
      const updated = await client.query("update pending_transactions set approved_by=$2::jsonb, approval_history=$3::jsonb, status=$4, approved_at=case when $4='approved' then now() else null end where id=$1 returning *", [id, JSON.stringify(approvedBy), JSON.stringify(approvalHistory), approved ? "approved" : "pending"]);
      if (approved) await finalizePendingTransaction(client, updated.rows[0]);
      await client.query("COMMIT");
      sendJson(res, 200, { ok: true, transaction: toPendingClient(updated.rows[0]) });
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    return;
  }
  if (req.method === "POST" && /^\/api\/pending-transactions\/[^/]+\/deny$/.test(url.pathname)) {
    const id = decodeURIComponent(url.pathname.split("/")[3]);
    const result = await pool.query("select * from pending_transactions where id=$1 and status='pending'", [id]);
    const row = result.rows[0];
    if (!row) { sendJson(res, 404, { error: "Pending transaction not found." }); return; }
    const eligible = Array.isArray(row.eligible_approvers) ? row.eligible_approvers : [];
    const access = await pool.query("select 1 from projects p join project_assignments a on a.project_id=p.id where p.name=$1 and a.member_mobile=$2 and a.role='Investor'", [row.project, currentUser.mobile]);
    if (!access.rows.length || !eligible.some(name => name.toLowerCase() === currentUser.name.toLowerCase())) { sendJson(res, 403, { error: "Only an eligible project investor can deny this transaction." }); return; }
    await pool.query("delete from pending_transactions where id=$1", [id]);
    sendJson(res, 200, { ok: true, denied: true }); return;
  }
  if (req.method === "GET" && url.pathname === "/api/transactions") { const result = await pool.query("select t.* from transactions t join projects p on p.name=t.project join project_assignments a on a.project_id=p.id where a.member_mobile=$1 order by t.created_at asc", [currentUser.mobile]); sendJson(res, 200, result.rows.map(toClient)); return; }
  if (req.method === "POST" && (url.pathname === "/api/transactions" || url.pathname === "/api/transactions/sync")) { sendJson(res, 405, { error: "Transactions must be submitted through the approval workflow." }); return; }
  if (req.method === "POST" && url.pathname === "/api/auth/register") {

  const body = JSON.parse(await readBody(req));

  const { name, email, mobile, password, role } = body;

  if (!name || !email || !mobile || !password || !["Investor", "Supervisor"].includes(role)) {
    sendJson(res, 400, {
      error: "All fields are required."
    });
    return;
  }

  const existing = await pool.query(
    `SELECT id
     FROM users
     WHERE email=$1
        OR mobile=$2`,
    [email, mobile]
  );

  if (existing.rows.length > 0) {
    sendJson(res, 400, {
      error: "Email or Mobile already exists."
    });
    return;
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const userId = randomUUID();
  await pool.query(
    `INSERT INTO users
    (id,name,email,mobile,password_hash,role)
    VALUES($1,$2,$3,$4,$5,$6)`,
    [
      userId,
      name,
      email,
      mobile,
      passwordHash,
      role
    ]
  );

  // Keep the investor/supervisor directory in sync immediately at signup.
  await pool.query(
    `INSERT INTO project_members (mobile, name, role)
     VALUES ($1, $2, $3)
     ON CONFLICT (mobile) DO UPDATE SET name=EXCLUDED.name, role=EXCLUDED.role`,
    [mobile, name, role]
  );

  setRefreshCookie(res, await issueRefreshToken(userId));
  sendJson(res, 200, {
    success: true,
    message: "Registration Successful"
  });

  return;
}
if (req.method === "GET" && url.pathname === "/api/users/lookup") {
  const identifier = String(url.searchParams.get("identifier") || "").trim();
  if (!identifier) { sendJson(res, 400, { error: "Enter an email address or mobile number." }); return; }
  const result = await pool.query(
    "select id, name, email, mobile, role from users where lower(email)=lower($1) or mobile=$1",
    [identifier]
  );
  if (!result.rows.length) { sendJson(res, 404, { error: "No registered user matches that email or mobile number." }); return; }
  sendJson(res, 200, result.rows[0]);
  return;
}
  if (req.method === "POST" && url.pathname === "/api/auth/login") {

  const body = JSON.parse(await readBody(req));

  const { mobile, password } = body;

  if (!mobile || !password) {
    sendJson(res, 400, {
      error: "Mobile and Password are required."
    });
    return;
  }

  const result = await pool.query(
    `SELECT * FROM users WHERE mobile=$1`,
    [mobile]
  );

  if (result.rows.length === 0) {
    sendJson(res, 401, {
      error: "Invalid Mobile or Password."
    });
    return;
  }

  const user = result.rows[0];

  const validPassword = await bcrypt.compare(
    password,
    user.password_hash
  );

  if (!validPassword) {
    sendJson(res, 401, {
      error: "Invalid Mobile or Password."
    });
    return;
  }

  sendJson(res, 200, {
    success: true,
    message: "Login Successful",
    token: signAccessToken(user),
    user: {
      id: user.id,
      name: user.name,
      role: user.role,
      mobile: user.mobile,
      email: user.email
    }
  });

  return;
}
if (req.method === "POST" && url.pathname === "/api/auth/forgot-password") {
  const { email } = JSON.parse(await readBody(req));
  const normalizedEmail = String(email || "").trim().toLowerCase();
  const result = await pool.query("select email from users where lower(email)=lower($1)", [normalizedEmail]);
  if (!result.rows.length) { sendJson(res, 404, { error: "No account exists for this email address." }); return; }
  const transport = createMailTransport();
  if (!transport) { sendJson(res, 503, { error: "Email delivery is not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS, and MAIL_FROM on the server." }); return; }
  // `randomInt` is cryptographically secure; OTPs must not be generated with
  // predictable browser-style randomness.
  const otp = String(randomInt(100000, 1000000));
  await pool.query("insert into password_reset_otps (email,otp_hash,expires_at) values ($1,$2,now() + interval '10 minutes') on conflict (email) do update set otp_hash=excluded.otp_hash, expires_at=excluded.expires_at", [normalizedEmail, await bcrypt.hash(otp, 10)]);
  await transport.sendMail({ from: process.env.MAIL_FROM || process.env.SMTP_USER, to: normalizedEmail, subject: "EARTH NEST DEVELOPERS password reset code", text: `Your password reset OTP is ${otp}. It expires in 10 minutes.` });
  sendJson(res, 200, { message: "OTP sent. Check your inbox." });
  return;
}
if (req.method === "POST" && url.pathname === "/api/auth/reset-password") {
  const { email, otp, password } = JSON.parse(await readBody(req));
  const normalizedEmail = String(email || "").trim().toLowerCase();
  if (!normalizedEmail || !otp || !password || String(password).length < 8) { sendJson(res, 400, { error: "Enter your email, OTP, and a password of at least 8 characters." }); return; }
  const result = await pool.query("select otp_hash, expires_at from password_reset_otps where email=$1", [normalizedEmail]);
  const reset = result.rows[0];
  if (!reset || new Date(reset.expires_at) < new Date() || !(await bcrypt.compare(String(otp), reset.otp_hash))) { sendJson(res, 400, { error: "The OTP is invalid or has expired." }); return; }
  await pool.query("update users set password_hash=$2 where lower(email)=lower($1)", [normalizedEmail, await bcrypt.hash(password, 10)]);
  await pool.query("delete from refresh_tokens where user_id=(select id from users where lower(email)=lower($1))", [normalizedEmail]);
  await pool.query("delete from password_reset_otps where email=$1", [normalizedEmail]);
  sendJson(res, 200, { message: "Password reset successfully. You can now sign in." });
  return;
}
  sendJson(res, 404, { error: "Not found" });
}

function serveStatic(req, res, url) { const pathname = decodeURIComponent(url.pathname === "/" ? "/welcome.html" : url.pathname); const fullPath = path.normalize(path.join(root, pathname)); if (!fullPath.startsWith(root)) { res.writeHead(403); res.end("Forbidden"); return; } fs.readFile(fullPath, (error, body) => { if (error) { res.writeHead(404); res.end("Not found"); return; } res.writeHead(200, { "Content-Type": types[path.extname(fullPath)] || "application/octet-stream" }); res.end(body); }); }
const server = http.createServer(async (req, res) => { const url = new URL(req.url, "http://" + (req.headers.host || "127.0.0.1")); try { if (req.headers.origin) { res.setHeader("Access-Control-Allow-Origin", req.headers.origin); res.setHeader("Access-Control-Allow-Credentials", "true"); } if (url.pathname.startsWith("/api/") || url.pathname === "/mcp") console.log(req.method, url.pathname); if (req.method === "OPTIONS") { setCorsHeaders(res); res.writeHead(204); res.end(); return; } if (await handleOAuth(req, res, url)) return; if (url.pathname === "/mcp") { await handleMcp(req, res); return; } if (url.pathname.startsWith("/api/")) { await handleApi(req, res, url); return; } serveStatic(req, res, url); } catch (error) { console.error(error); sendJson(res, 500, { error: error.message || "Server error" }); } });
ensureSchema().then(() => server.listen(port, "0.0.0.0", () => console.log("EARTH NEST DEVELOPERS app running on port " + port))).catch(error => { console.error("Database setup failed:", error); process.exit(1); });
