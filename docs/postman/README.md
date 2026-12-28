# WatchTower API — Postman pack

Import this pack into Postman (or Insomnia / Bruno) to call the WatchTower control-plane REST API.

## Files

| File | Purpose |
|---|---|
| `WatchTower.postman_collection.json` | All requests, grouped by area, with collection-level Bearer auth and test scripts that capture created ids |
| `WatchTower.local.postman_environment.json` | Environment with `base_url`, `watchtower_token` (secret), `org_id`, and id placeholders |

## 1. Start WatchTower

```bash
# PyPI
pipx install watchtower-podman
WATCHTOWER_API_TOKEN="change-this-token" watchtower-deploy serve --host 127.0.0.1 --port 8000

# or Docker
export WATCHTOWER_API_TOKEN="change-this-token"
docker compose -f docker-compose.app.yml up -d --build
```

The control plane listens on `http://127.0.0.1:8000` by default.

## 2. Import into Postman

1. **Import** → drop both JSON files.
2. Pick the **WatchTower Local** environment (top-right selector).
3. Edit the environment:
   - `watchtower_token` → the value you set for `WATCHTOWER_API_TOKEN` (kept as a secret).
   - `org_id` → your organization id.
   - `project_id` → the project you want to deploy.
4. Every request sends `Authorization: Bearer {{watchtower_token}}` automatically.

Run the **creation** requests first — their test scripts save returned ids into `{{member_id}}`, `{{connection_id}}`, `{{node_id}}`, and `{{network_id}}` so the follow-up requests work without copy-paste.

## 3. Endpoints included

### Health
| Method | Path |
|---|---|
| GET | `/api/health` |

### Team members
| Method | Path |
|---|---|
| POST | `/api/orgs/{org_id}/team-members` |
| GET | `/api/orgs/{org_id}/team-members` |
| PUT | `/api/team-members/{member_id}` |
| DELETE | `/api/team-members/{member_id}` |

### GitHub connections
| Method | Path |
|---|---|
| POST | `/api/orgs/{org_id}/github-connections` |
| GET | `/api/orgs/{org_id}/github-connections` |
| PUT | `/api/github-connections/{connection_id}` |
| DELETE | `/api/github-connections/{connection_id}` |

### Deployment nodes
| Method | Path |
|---|---|
| POST | `/api/orgs/{org_id}/nodes` |
| GET | `/api/orgs/{org_id}/nodes` |
| GET | `/api/org-nodes/{node_id}/health` |
| PUT | `/api/org-nodes/{node_id}` |
| DELETE | `/api/org-nodes/{node_id}` |

### Node networks
| Method | Path |
|---|---|
| POST | `/api/orgs/{org_id}/node-networks` |
| POST | `/api/node-networks/{network_id}/nodes` |
| GET | `/api/orgs/{org_id}/node-networks` (lists networks + their nodes) |
| PUT | `/api/node-networks/{network_id}` |
| DELETE | `/api/node-networks/{network_id}/nodes/{node_id}` |
| DELETE | `/api/node-networks/{network_id}` |

### Deployments
| Method | Path |
|---|---|
| POST | `/api/projects/{project_id}/deployments` |

## 4. Equivalent curl

```bash
curl http://127.0.0.1:8000/api/orgs/org_456/nodes \
  -H "Authorization: Bearer $WATCHTOWER_API_TOKEN"

curl -X POST http://127.0.0.1:8000/api/orgs/org_456/nodes \
  -H "Authorization: Bearer $WATCHTOWER_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"production-server-1","hostname":"prod1.infra.local","port":22,"max_concurrent_builds":2}'
```

## 5. Notes

- **Other API apps** (n8n, Zapier, scripts, your own backend) work the same way: base URL + `Authorization: Bearer <token>` + JSON bodies.
- **Reaching it from another machine:** connect that machine to your tailnet (Tailscale) or use an SSH tunnel. Don't expose port 8000 publicly without TLS.
- **FastAPI spec:** if your build serves OpenAPI, you can also import `http://127.0.0.1:8000/openapi.json` directly and Postman will generate the full collection from the live server.
- Access is scoped per organization; a token is valid only for the org it was issued for, and permission flags (`can_manage_nodes`, `can_manage_team`, `can_trigger_deployments`, …) are enforced server-side.
