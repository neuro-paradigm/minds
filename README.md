# MINDS page

The page at `https://minds.neuroparadigm.in` and its backend, on Cloudflare Workers. A push to `main` puts it online.

```
browser --> minds.neuroparadigm.in (this Worker) --(login)--> api.neuroparadigm.in/<model>/score
```

| File | What it is |
|---|---|
| `public/index.html` | The page |
| `public/pose/1.5.0/` | The live camera's body tracker: Google's MediaPipe (`@mediapipe/tasks-vision` 1.5.0 and its `pose_landmarker_full` model, Apache-2.0), with one change: its usage metrics to Google are switched off |
| `worker.js` | The backend: adds the models' login and translates their results for the page |
| `schizoeye_sample.json` | The made-up sample behind *Load sample* |
| `wrangler.jsonc` | Cloudflare settings: name, address, models' address |

## Set up once

1. Cloudflare: **Workers & Pages** > **Create application** > **GitHub** > this repository > **Save and Deploy**. Leave the build command empty; the deploy command is `npx wrangler deploy`.
2. The Worker > **Settings** > **Variables and Secrets** > **Add**, type **Secret** (not Text), three times:
   - `MINDS_USER` and `MINDS_PASS`: the models' login. Until both are set, the page opens but every model shows as unreachable.
   - `RUN_PASS`: a password of your choice that people type in to run a model. Until it is set, nobody can run one.

Never put the login or the password in a file here.

## Good to know

- Everyone who has the address can look around; running a model asks for `RUN_PASS`. A browser that gave it can run models for one hour, or until it is closed. To change the password, change the secret: everyone is then asked again.
- To ask for a login before the page opens at all, add two more secrets: `PAGE_USER` and `PAGE_PASS`.
- PACE ASD can use a live camera. The browser follows the body itself: the video stays on the device, and only 33 body points per picture go to the model. It records up to 20 seconds, picks out the walks towards the camera and averages their scores, because PACE reads 5 seconds at a time. Browsers keep the files in `public/pose/1.5.0/` for a year, so never change them in place: put a new version in a new folder and change the path in `worker.js` and `public/index.html`.
- Uploads can be up to 100 MB. Files go through Cloudflare to the models' server; this Worker does not store them.
