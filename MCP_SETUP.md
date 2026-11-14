# EarthNest remote MCP server

The deployed application exposes a Streamable HTTP MCP endpoint at:

```
https://YOUR-RENDER-SERVICE.onrender.com/mcp
```

It exposes project and expense tools: `list_projects`, `list_transactions`,
`list_pending_transactions`, `get_project_summary`,
`summarize_expenses_by_person`, `add_expense`,
`approve_pending_transaction`, and `approve_all_pending_transactions`.

No delete, deny, project-management, or direct-ledger-write tool is exposed.
`add_expense` always creates a pending approval request; it only reaches the
approved ledger after the existing investor approval rules are met.

`receiver-names.json` is the paid-to name registry. Every existing receiver
name has a `name` entry, and optional `aliases` map common variations to that
canonical spelling. For example, new `Patrol` paid-to entries save as
`Petrol`, and either word matches the expense keyword filter. Add names or
aliases to this JSON file as customers use them; both the browser and server
use the same registry.

## Multi-user credentials

Every portal user creates their own MCP bearer token. Tokens are hashed in the
database, can be revoked independently, and inherit only the project
assignments of their owner. No `MCP_ACCESS_TOKEN` or `MCP_USER_MOBILE`
environment variable is needed.

While signed in to the portal, create a token (it is shown exactly once):

```http
POST /api/mcp/tokens
Authorization: Bearer <portal access JWT>
Content-Type: application/json

{"label":"My Claude desktop"}
```

List a user's token metadata with `GET /api/mcp/tokens`, or revoke a lost token
with `DELETE /api/mcp/tokens/<token-id>`. The raw token is never stored or
returned again after creation.

## Connect a client

Use the public HTTPS URL ending in `/mcp` and send:

```
Authorization: Bearer <YOUR_PERSONAL_MCP_TOKEN>
```

For Claude Desktop, a remote-server configuration has this shape:

```json
{
  "mcpServers": {
    "earthnest": {
      "type": "http",
      "url": "https://YOUR-RENDER-SERVICE.onrender.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_PERSONAL_MCP_TOKEN"
      }
    }
  }
}
```

For ChatGPT, create a custom MCP connection in the workspace Apps/Plugins
settings, enter the same public HTTPS endpoint, and choose bearer/API-key
authentication if offered. Use the token as the secret value. ChatGPT custom
MCP connections require a workspace and permissions that allow custom MCP
connections; use OAuth instead when the workspace requires per-user sign-in.
