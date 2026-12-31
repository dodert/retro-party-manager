# Retro Party Manager

A mobile-first web app to record scores and see rankings at retro gaming parties. The interface is in Spanish by default and can be switched to English.

- **Admin** (`/admin`, with user name and password): creates parties, players and games, hands out access links and corrects results. The settings of each party can also fill it with real retro games and test players, and add random results of those players to see how the rankings and Telegram change.
- **Players**: enter with a personal link or a code, with no password. They choose a pixel art avatar, record results, with an optional photo, and see the rankings. They can also add their Telegram user name so that the admin can find them. They can edit their own results while the party is open and until the admin corrects them; every change is recorded with its author, date and previous value, and the admin can see it.

## Install on Unraid

The image is published to `ghcr.io/dodert/retro-party-manager:latest` every time `main` changes.

1. **Download the template** from [dodert/unraid-templates](https://github.com/dodert/unraid-templates) with this line in the Unraid terminal. Run it again to update the template.

   ```sh
   mkdir -p /boot/config/plugins/dockerMan/templates-user && curl -fsSL https://raw.githubusercontent.com/dodert/unraid-templates/main/retro-party-manager.xml -o /boot/config/plugins/dockerMan/templates-user/my-retro-party-manager.xml
   ```

2. In Unraid, go to **Docker > Add Container**, choose the `retro-party-manager` template and fill in the admin password and the public address.
3. **Point your domain** to the container port with your reverse proxy and turn on HTTPS. The proxy must keep the `Host` header, send `X-Forwarded-For` and `X-Forwarded-Proto`, and allow 20 MB uploads.
4. Open `https://your-domain/admin`.

To update, pull the image again and recreate the container. The bottom of the admin pages shows the version in use, which is the start of its [commit](https://github.com/dodert/retro-party-manager/commits/main).

The template and its icon are edited in [`unraid/`](unraid). When they change in `main`, the *Sync Unraid template* workflow copies them to `dodert/unraid-templates`. It needs the `TEMPLATES_TOKEN` secret: a fine-grained token with **Contents: Read and write** on that repository only.

With Docker Compose: copy `.env.example` to `.env`, fill it in and run `docker compose up -d`.

### Pre-release images

To try a branch before merging it, go to **Actions > CI > Run workflow** on GitHub, choose the branch and run it. If the tests pass, it publishes two tags of `ghcr.io/dodert/retro-party-manager`:

- `pre-release`: always the last branch built, whichever it is.
- `pre-release-<branch>`: the last build of that branch, with any character that is not a letter, number, `.`, `_` or `-` replaced by `-`. For example, `feature/voting` becomes `pre-release-feature-voting`.

Run a pre-release in a second container, with its own port and **its own data folder**. A pre-release can change the database in ways that the stable version does not understand.

### Variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `ADMIN_USER` | Yes | Admin user name. |
| `ADMIN_PASSWORD` | Yes | Admin password, 10 characters or more. Restarting with a new one closes the admin sessions. |
| `BASE_URL` | Recommended | Public address used in the links. Without it, the links use the address you open the admin with. |
| `TRUST_PROXY` | No (1) | Reverse proxies in front: their addresses or how many there are. Set it to 0 if there are none. See [Security](#security). |
| `DEFAULT_LANG` | No (`es`) | Language of the interface until each person chooses another: `es` or `en`. |
| `TELEGRAM_BOT_TOKEN` | No | Token of the bot that posts in Telegram. See [Telegram](#telegram). |
| `TZ` | No | Time zone for dates. Unraid sets it by itself. |
| `PUID`, `PGID` | No (99, 100) | Owner of the data. |

### Security

- **Use a long, random `ADMIN_PASSWORD`.** The admin can see and change everything, and its login page is on the internet.
- **Set `TRUST_PROXY` to the address of your proxy**, for example `172.18.0.5`, or several addresses or networks separated by commas. The limit of failed logins depends on it. With a number, anyone who reaches the container port without going through the proxy, such as a guest on your Wi-Fi, can fake their address and avoid the limit. If the proxy has Cloudflare in front, add [its ranges](https://www.cloudflare.com/ips/) too. Do not include the network your guests use. With a wrong value, the limit can also block everyone.
- **To check it**, type a wrong password in `/admin` from a phone on mobile data and look at the container log. It shows `Failed admin login from <address> (connection from <address>)`: the first one must be the public address of the phone, and the second one is that of your proxy.
- **Do not open the container port on your router**, only the proxy.
- **Do not share the data folder** on your network: the database holds the links and codes of the players.

### Backup

Everything is in the data folder: `party.db*` and `photos/`. Stop the container before copying it.

Make a copy before updating if you may want to go back: an update can upgrade the database, and an older image does not start with an upgraded one.

## Voting for the games

1. Create the party, add the candidate games and send the players their links.
2. In **Settings**, set the status to **Voting open**, enter how many games will be played and choose when voting ends. The time is that of the server (`TZ`).
3. Each player sorts the games by preference, as many as they want, knowing how many will be played, and can change their vote until the deadline. The first choice gives a game as many points as games are in the party, and each next one gives 1 less. Players see the points once voting ends. The admin sees them at any time in **Voting**, with the votes for each game and who is missing. The formula is `votePoints`, in [`src/ranking.js`](src/ranking.js).
4. The games with most points come ticked in **Voting**, and ties for the last place are pointed out. Change them if needed and open the party. Players can now record results, and the games left out disappear from their pages and from the rankings.

## Recording a match

In games by position, whoever records a new match chooses who they played against: one rival in games with 2 positions per match, or several in the rest. Each rival then sees the match on their home page and records their own position. Anyone who has recorded a position can edit the rivals, except those who have already recorded theirs, and the change is recorded.

## How rankings work

- **By points:** the highest score of each player counts.
- **By position:** the best position of each player across all their matches counts. Each game sets how many positions a match has; if left empty, there are as many as players in the party. In games with 2 positions per match (one against one), the number of wins breaks ties.
- **Overall:** each game adds `100 × (players − rank + 1) / players`. Not playing adds 0 and tied players get the same. The formula is `overallPoints`, in [`src/ranking.js`](src/ranking.js).
- **Unconfirmed match:** only one player has recorded it. It counts, but the admin sees it marked, with the rivals who are missing.
- **Conflict:** two players with the same position in the same match. They and the admin see it until it is corrected.

## Telegram

A bot can post the news of each party in a Telegram group with two topics: one to talk, and one for results, which is closed so that only the bot and the administrators who can manage topics write in it.

1. Create a bot with [@BotFather](https://t.me/BotFather) and put its token in `TELEGRAM_BOT_TOKEN`. The token controls the bot: do not share it. The app only reads it from there, and never shows it or saves it in the database.
2. Create a group in Telegram and turn on **Topics** in its settings.
3. Add the bot to the group as an administrator, with permission to manage topics, delete messages, invite users and pin messages.
4. In the **Telegram** tab of the party, choose the language of the messages, send the message shown there in the group and press **Connect**. The bot renames the general topic, creates the results topic and saves an invitation link.

It posts when voting opens, the chosen games, new records in games by points, changes of leader and the final podium. The ranking is a single pinned message that is edited with every change, instead of a new one each time. Another one, edited too, shows who plays each game and their rank, with a link to `BASE_URL`; with many games or players, it shows fewer players per game so that it fits in one message. A third one, not pinned, lists who has not played each game yet. Each one can be turned off, and the voting, the ranking and the podium can also be posted by hand. Records, leaders and these three messages arrive without sound, and single scores are not posted. The messages include the names of the players, so everyone in the group sees them.

The ranking, the ranking of each game and who has not played can also be deleted from the group in the same tab, which turns them off too. The bot needs permission to delete messages.

To clean up after testing, **Empty the results topic** deletes that topic with all its messages and starts a new one. The results of the party are kept, so its rankings are posted again.

The same tab has a button to send the invitation by WhatsApp, and players see another one to join on their page. Both also work without a bot, by pasting the invitation link of the group.

Each player can have a Telegram user name, added by them or by the admin in the **Players** tab, which then shows a button to open a chat with them. The other players do not see it in the app, but the bot mentions them with it in the group, as `@user (Name)`, in records, changes of leader and the podium. Mentions can be turned off in the **Telegram** tab, and the rankings never include them.

Players without a user name can press **Connect Telegram** on their page, which opens the bot, and then **Start**. The app saves the identifier of their account, and the bot mentions them by their name. Telegram does not allow opening a chat from that identifier on a web page, so the admin does it by pressing the name in a mention.

The app only makes outgoing requests to `api.telegram.org`, so no port has to be opened. It reads the messages that the bot receives to connect groups and players, and ignores the rest. Telegram only lets one program read them, so do not use the same bot in two containers at once. If Telegram cannot be reached it tries again for about 13 minutes. Messages waiting to be sent are lost if the container restarts.

## Development

Requires Node 22 or later.

```sh
npm install --ignore-scripts
cp .env.example .env   # fill in ADMIN_PASSWORD and set TRUST_PROXY=0
npm run dev
npm test
```

The texts in the code are in English and their Spanish translation is in [`locales/es.json`](locales/es.json). The tests check that none is missing. To add a language, define it in [`src/i18n.js`](src/i18n.js) and create its `locales/<lang>.json`.

The avatars are original drawings kept as text in [`src/avatars.js`](src/avatars.js). To add one, append it to the list and translate its name.

## License

[GPL-3.0](LICENSE)
