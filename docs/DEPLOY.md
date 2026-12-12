# Deploy to GitHub and Render

## 1. Put the code on GitHub

Create an empty repository on GitHub (for example `classroom-companion`, private is fine). Then, in the project folder:

```bash
git remote add origin https://github.com/<your-user>/classroom-companion.git
git push -u origin main
```

`.env`, `data/`, and `node_modules/` are git-ignored, so the bot token never leaves your machine through git.

GitHub Actions runs `npm test` on every push (see `.github/workflows/test.yml`).

## 2. Create the Render web service

1. In Render, choose **New → Blueprint** and select your GitHub repository. Render reads `render.yaml`.
2. When prompted, fill in the secrets:
   - `BOT_TOKEN`: the token from @BotFather.
   - `MINI_APP_URL`: leave it empty for now, then come back to it in step 3.
   - `ANTHROPIC_API_KEY`: optional. Without it, teachers are told the assistant is unavailable.
3. Wait for the first deploy. Your public URL looks like `https://classroom-companion.onrender.com`.
4. Go back to **Environment**, set `MINI_APP_URL` to that URL, and save. Render redeploys.

## 3. Connect the bot to the Mini App

In @BotFather, send `/setmenubutton`, choose your bot, and give the Render URL. This adds the **Open** button in the bot's chat. Telegram needs the URL to be HTTPS, which Render provides.

## 4. Check it works

- Open the URL in a browser. You should see the "Opening your classroom" page. Outside Telegram it will say to open the page from Telegram.
- Check the Render logs for `bot_polling_started` and `server_started`.
- The seed prints the invite codes in the logs on the first start. Send `/start CODE` to the bot from each test account.

## Important: free-plan limits

- **The database is not persistent on the free plan.** Render's free disk resets on every deploy or restart, so the pilot data (links, assignments, states) is lost each time. The seed then recreates the demo school with new codes. This is fine for a demo, not for a pilot.
- For a real pilot, use a paid plan with a persistent disk: add a disk in `render.yaml` mounted at `/var/data`, and set `DATABASE_PATH=/var/data/classroom.db`.
- Free web services sleep after inactivity. The first message after a sleep can be slow, and reminders only run while the service is awake.

## Rollback

In Render, open **Deploys** and choose **Rollback** on the previous deploy.

## Do not run two copies

Telegram allows only one poller per bot token. If a local `npm start` is running with the same token, the Render instance gets 409 Conflict errors. Stop the local copy before relying on Render.
