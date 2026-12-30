# MINDS page

The page at `https://minds.neuroparadigm.in` and its backend, on Cloudflare Workers. A push to `main` puts it online.

```
browser --> minds.neuroparadigm.in (this Worker) --(login)--> api.neuroparadigm.in/<model>/score
```

| File | What it is |
|---|---|
| `public/index.html` | The page |
| `worker.js` | The backend: adds the models' login and translates their results for the page |
| `schizoeye_sample.json` | The made-up sample behind *Load sample* |
| `wrangler.jsonc` | Cloudflare settings: name, address, models' address |

## Set up once

1. Cloudflare: **Workers & Pages** > **Create application** > **GitHub** > this repository > **Save and Deploy**. Leave the build command empty; the deploy command is `npx wrangler deploy`.
2. The Worker > **Settings** > **Variables and Secrets** > **Add**, type **Secret**: `MINDS_USER` and `MINDS_PASS`, the models' login. Until both are set, the page opens but every model shows as unreachable. Use **Secret**, not Text.

Never put the login in a file here.

## Good to know

- The page is open to everyone who has the address. To ask for a login, add two more secrets: `PAGE_USER` and `PAGE_PASS`.
- Uploads can be up to 100 MB. Files go through Cloudflare to the models' server; this Worker does not store them.
