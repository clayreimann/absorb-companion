# Absorb companion

A small store that sits beside an Audiobookshelf or BookOrbit server, for things the server has no place for: Absorb settings kept in step between devices, ratings and reviews, recommendations, announcements from admins, what others are reading if they choose to share it, listening together, private notes on books, a series scan, and podcasts on BookOrbit.

Run one companion per server. The Absorb apps find it at `/absorb/companion/` on the address they sign in at, so something has to forward that path to it. Normally that is the Absorb web container, with `COMPANION_URL: http://absorb-companion:8787`.

It is plain Node with no packages to install.

## Setting it up

There are two containers: the Absorb web container, which people's apps talk to, and the companion behind it. Both get the same `SERVER_URL`, the address of your Audiobookshelf or BookOrbit server as the containers can reach it.

```yaml
services:
  absorb-web:
    image: ghcr.io/pounat/absorb-web:beta
    restart: unless-stopped
    environment:
      SERVER_URL: http://192.168.1.50:13378
      COMPANION_URL: http://absorb-companion:8787
    ports:
      - "8080:80"

  absorb-companion:
    image: ghcr.io/pounat/absorb-companion:latest
    container_name: absorb-companion
    restart: unless-stopped
    environment:
      SERVER_URL: http://192.168.1.50:13378
    volumes:
      - ./absorb-data:/data
```

For BookOrbit it is the same file with BookOrbit's address in both places, such as `SERVER_URL: http://192.168.1.50:3000`. The companion works out which kind of server it has by asking it.

The companion needs no port of its own. Only the web container talks to it, over the compose network.

### How the apps find it

The apps look for the companion at `/absorb/companion/` on the address people sign in at, so there is nothing to type in. That leaves two ways to set it up:

- People sign in at the web container's address (`http://your-host:8080` above). It passes everything else through to your server, so the apps work the same as before.
- Your server already has its own address behind a reverse proxy. Send `/absorb/` on that address to the web container and nobody has to change anything. In Caddy that is:

```
reverse_proxy /absorb/* absorb-web:80
```

To check it, open `/absorb/companion/capabilities` on the address people sign in at. It should answer with the companion's version and the services it offers. A 404 means the web container has no `COMPANION_URL`, and a 502 means it cannot reach the companion.

### Turning things on

Sign in to the Absorb app as a server admin and open Settings, then Absorb companion. That page has a switch for each service, the announcements, the server key and the companion's log. There is no web page of the companion's own.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `SERVER_URL` | `http://audiobookshelf:80` | The server it checks sign-ins against. |
| `ABSORB_COMPANION_DATA` | `/data` | Where it keeps its files. |
| `ABSORB_COMPANION_PORT` | `8787` | The port it listens on. |
| `ABSORB_COMPANION_HOST` | `0.0.0.0` in the image, `127.0.0.1` outside it | The address it listens on. |
| `ABSORB_COMPANION_FEATURES` | all of them | The services the app may offer, separated by commas or spaces. |
| `TZ` | UTC | The time zone that podcast check times are read in, such as `America/Denver`. |
| `PUID` | `1000` | The user id it runs as. |
| `PGID` | `1000` | The group id it runs as. |

The container starts as root only long enough to hand the data folder to `PUID` and `PGID`, then runs as that user. 1000 is the `node` user in the image. The folder is only gone through when it or something directly in it belongs to someone else, as after updating from a version that ran as root, so a normal start is quick. If the container is started as another user already, with `user:` in the compose file, it changes nothing and that user needs to be able to write the folder. `PUID: 0` keeps it running as root.

The names `ABSORB_COMPANION_FEATURES` takes are `sync`, `ratings`, `rating-names`, `announcements`, `recommendations`, `notes`, `reading`, `together`, `series` and `podcasts`. Anything left out is never offered. Of the ones allowed, server admins pick which are on from the Absorb companion page in the app's settings. Ratings, recommendations, listening together, the series scan and podcasts start off. Notes are only offered on Audiobookshelf and podcasts only on BookOrbit, since each server already has the other.

## The server key

Some services need the companion to ask your server things by itself, without anyone's app open. For that an admin gives it an API key of the server from the Absorb companion page, either by letting the app create one named Absorb companion or by pasting one in. The key has to have admin access. On BookOrbit it also has to be able to make changes, not only read. BookOrbit only shows that to someone who signed in the usual way, so hand a pasted key over while signed in like that, not with an API key.

People who sign in to Absorb with a BookOrbit API key can read everything they normally could. The first time such a key tries to change something, the companion asks BookOrbit whether the key can only read, with a request BookOrbit always turns down, so nothing on the server changes. A key that can only read changes nothing through the companion either.

With a key the companion can:

- Run the series scan on a schedule and keep the result for everyone, the web version included.
- With the series scan on, notice books added to the server, so the app can tell people when one lands in a series they finished.
- On Audiobookshelf, read the progress of people who chose to share what they are reading, whatever app they listen with.

The companion checks the key with the server, keeps it in `server-key.json` and never sends it back to any app. Removing it from the page also deletes a key the app created from the server.

## Listening together

For when people sit down with the same book and one of them plays it out loud. Whoever plays picks who is there, each of them says yes in their own Absorb, and their own place in the book follows along.

The companion only passes the place on. Each person's own app writes it to their own account, right away if it is open and otherwise the next time it is, up to 30 days later. It ends when the person playing stops it, when the book is finished, or after two hours with nothing played. Someone who had not answered by then can still say they were there for two days.

## What is in /data

- `companion.log`, and `companion.log.1` once it turns over: the log admins can read and save in the app.
- `config.json`: which services the admins turned on.
- `server-key.json`: the server API key an admin handed over. Treat it, and the folder, like a password.
- `podcasts-secret`: what podcast stream links are signed with.
- `ratings.json`, `announcements.json`, `recommendations.json`, `reading.json`, `notes.json`, `people.json`: things shared across the server.
- `together.json`: who is listening together, and where in the book they are.
- `series-scan.json`, `series-state.json`, `series-arrivals.json`, `series-removed.json`: the series scan.
- `podcasts.json` and the `podcasts/` folder: the shows and their downloaded episodes.
- `users/`: each person's own settings and podcast progress.

## Updating

```sh
docker compose pull absorb-companion
docker compose up -d absorb-companion
```

Everything it keeps is in the data folder, so nothing is lost. The first start after updating from an image that ran as root hands the folder over to `PUID` and `PGID`, which takes a moment longer with a lot of podcast episodes in it. The version it runs shows on the Absorb companion page in the app. Use a version tag in place of `latest` if you would rather pick when it changes.

The app and the companion do not have to be updated together. An app only shows the services the companion it finds offers.

## Backing up

Copy the data folder. That is all of it. The `podcasts/` folder inside holds downloaded episodes and can get large. `server-key.json` and `podcasts-secret` are secrets, so keep the copy somewhere private.

To bring it back, put the folder where it was and start the container.

## How sign-in works

Nobody signs in to it. The app sends the sign-in it already has, the companion asks the server who that is, and each person only ever reaches what is filed under their own account. Anything only an admin can do is checked with the server again every time.

## Tests

```sh
node --test server.test.mjs podcasts.test.mjs together.test.mjs
```

Name the files. `node --test .` does not work on Windows here.

## Putting out a new version

Raise `VERSION` in `server.mjs`, then run the Companion Image workflow. It runs the tests, and it stops if that version is already published unless replace is turned on.

## License

Copyright (C) 2026 Nathan Poulson

This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for more details.

You should have received a copy of the GNU General Public License along with this program. If not, see <https://www.gnu.org/licenses/>.
