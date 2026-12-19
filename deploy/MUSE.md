# Using your Muse account as an AI model (muse2gate)

[muse2gate](https://github.com/h4rcakedv/muse2gate) turns your own Muse account into an OpenAI-compatible API on
your server. The agent then uses it like any other model in **AI models**.

**Read this first**
- It is **unofficial**. It signs in to Muse with your account's session, and can stop working whenever Muse changes.
  Use it for your own account only.
- Keep **at least one other model** (Groq, Gemini…) in AI models. If Muse stops answering, the agent moves to the
  next model by itself.
- It runs only inside the server (`127.0.0.1:8080`). Nothing new is opened to the internet.

## 1. Install on the server (once)

On the server, in the agent's folder:

```bash
bash deploy/setup-muse.sh
```

What the script does:
- Installs Docker.
- Adds swap if the server is small.
- Downloads muse2gate to `/opt/muse2gate` and makes its settings with a new **admin token** and **API key**.
- Starts it, then prints both values.

To see them again later:

```bash
bash deploy/setup-muse.sh key
```

## 2. Sign in to Muse (once, and again if the login expires)

### Easiest: paste one cookie (no tunnel, no server browser)

1. On your computer, open <https://muse.ai> in Chrome and sign in.
2. Press **F12**, then go to **Application → Cookies → https://muse.ai**.
3. Click the row **`hatch_sess`** and copy its **Value**.
4. On the server, run this and paste the value when asked (nothing shows while you paste):

   ```bash
   bash deploy/setup-muse.sh cookie
   ```

   It tells you right away whether Muse answers.

If Muse later says the cookie has expired, repeat these four steps. The cookie is a login: never share it.

### Or: the sign-in window

The sign-in page is only reachable from the server itself, so open a tunnel from your own computer.

1. On your computer (PowerShell or Terminal), keep this window open:

   ```bash
   ssh -L 8080:127.0.0.1:8080 ubuntu@YOUR_SERVER_IP
   ```

2. In your browser, open <http://localhost:8080/cookie>.
3. Enter the **admin token**, then sign in to your Muse account in the window shown there.

After signing in you can close the tunnel. The browser used for sign-in takes about 1.5 GB of memory. On a small
server, free that memory afterwards:

```bash
sudo docker compose -f /opt/muse2gate/docker-compose.yml stop muse-browser
```

**No SSH tunnel possible** (your Wi-Fi blocks it, or a VPN breaks `localhost`)? You can open the sign-in page on
your agent's own HTTPS address for a few minutes instead.

```bash
bash deploy/setup-muse.sh console-on
```

It prints a link (`https://muse.<your address>/cookie`), a browser password and the admin token. Sign in to Muse
there. Then close the page again; this also frees the browser's memory:

```bash
bash deploy/setup-muse.sh console-off
```

## 3. Add it in the agent

**AI models → Add a model → "Muse (muse2gate)"**:
- **API key:** the one the script printed.
- **Model:** `muse-ephemeral`. It is the default and the best choice: each request stands alone, so customer
  chats never pile up in your Muse account and never mix.
- **Base URL:** filled in already (`http://127.0.0.1:8080/v1`).

Press **Test**. Then use Up/Down to place it in the chain. As a backup, put it **after** your main model.

## Everyday commands

```bash
bash deploy/setup-muse.sh status   # running? does the API answer?
bash deploy/setup-muse.sh logs     # recent log
bash deploy/setup-muse.sh          # update to the newest version (keeps your settings)
bash deploy/setup-muse.sh stop     # stop it; the agent uses your other models
```

## If it stops answering

| What you see | What to do |
|---|---|
| The model shows an error in **AI models** | Run `bash deploy/setup-muse.sh status`. |
| The status is not "running" | Run `bash deploy/setup-muse.sh` again. |
| It is running but answers fail | The Muse login has probably expired: run `bash deploy/setup-muse.sh test`, then sign in again (step 2). |
| Answers are slow | Muse goes through a browser session, so it is slower than an API. The agent waits up to 60 s for a customer reply, then uses the next model. |
| Pasting the cookie says "authentication failed" | Run `bash deploy/setup-muse.sh diagnose` and paste the cookie again. It prints the real reason. |
| Diagnose says "VM unavailable" | The cookie is fine; your Muse workspace is asleep. Open muse.ai, send Muse one message, then run `bash deploy/setup-muse.sh wake` and paste the cookie. It waits up to 3 minutes, then saves the cookie and tests it. |

## Remove Muse completely

```bash
bash deploy/setup-muse.sh uninstall
```

This removes the muse2gate containers, images, its saved login, its folder and Docker. The agent keeps running on its other models.
