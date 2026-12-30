<p align="center">
  <img src="public/og.png" alt="FSP · Front Seat Plex: Why should backseaters have all the fun?" width="720">
</p>

# FSP · Front Seat Plex

**Your Plex library in the Tesla browser, even after the car shifts out of Park.**

The Tesla browser pauses every `<video>` element once the car is in Drive. FSP never uses one in the car. It streams your Plex titles as video drawn on a `<canvas>`, with the sound played through Web Audio. Neither of those is a media element, so Drive mode leaves them alone. On phones, tablets and computers it plays Plex's own stream in a normal video player.

It's built on [madpowah/tesla-video-drive](https://github.com/madpowah/tesla-video-drive), which worked out the canvas technique for Twitch. FSP replaces Twitch with your own Plex server and adds Plex sign-in, a full library browser, and hardware encoding on an Intel iGPU.

> [!WARNING]
> **Watching video while driving is dangerous and illegal in most places.** It takes your eyes and attention off the road, and it can get you, your passengers or other people killed. **Never watch while you are driving.**
>
> FSP is a personal project and a technical exercise in what the car's browser can do. It is meant for watching **while parked or charging**, and for **passengers** (on the rear screen, or in the front seat when someone else is driving). You are responsible for obeying the law and for how you use it. The authors accept no responsibility for misuse, injury, damage or fines.
>
> FSP is not affiliated with, endorsed by or supported by Tesla, Inc. or Plex, Inc.

## Features

- **Plays in the car's browser in Park and in Drive.** Video goes to a `<canvas>` (JSMpeg) and sound to Web Audio, the two parts of the browser Drive mode doesn't pause.
- **Your Plex, your sharing.** Sign in with Plex. The server's owner claims FSP on the first sign-in, and after that anyone the Plex server is shared with can sign in. Each person sees only the libraries shared with them, and Plex Home profiles can be switched from the account menu (with their PIN).
- **Plex's own home screen.** Recently Added, Continue Watching and the other rows come from Plex, with search, posters, episodes, Skip intro and Up Next (at the credits, where Plex has marked them).
- **A page per library.** A tab on the left edge opens your libraries. Each one has Plex's rows for it, and everything in it sorted A–Z, by date added, released or year, with Unwatched and genre filters and an A–Z jump.
- **Sound and subtitles in the car.** Film, Boost (dialogue lifted, quiet parts louder; the default) or Night (loud parts tamed too), any of the title's sound tracks, and its text subtitles drawn over the picture. Forced subtitles (the foreign-language lines) turn on by themselves for your sound track's language, like Plex's "shown with foreign audio".
- **Light on the server.** On an Intel iGPU, FSP decodes and re-encodes to H.264 entirely on the GPU: about 6% of one CPU core per car, sound included. A 4K title plays from its 1080p copy in another library when there is one.
- **Made for the car's screen.** Big buttons and a code sign-in (enter it at plex.tv/link on your phone). Quality is picked per car: 1080p on newer cars, 720p on older ones. Up to 30 seconds is sent ahead, so a dead zone on the drive doesn't interrupt it.
- **Phones and computers too.** Plex's own stream in a regular player, "Original" quality up to 1080p, with a bitrate cap for viewers outside your network.
- **Shows up in Plex and Tautulli** as "FSP · Tesla", "FSP · iPhone" and so on, with progress and watched status kept in sync.
- **Your screens in step.** Open FSP on another screen signed in to the same account (the car's other seat, a phone) and Home offers **Follow** for what's playing elsewhere. The followed screen leads: the followers play the same title at the same place, and pause, seek and move on with it. Small gaps close by playing up to 10% faster or slower, not by jumping. A follower starts muted, its controls are locked, and its bar has **Make This Primary** (the sound moves with it) and **Stop Following**. Only the leader's progress goes to Plex.
- **Watch Party in the car** with [Frunk](https://github.com/jbuxxy/frunk) (optional): one shared stream per party, however many cars join.

## Screenshots

<table>
  <tr>
    <td><img src="docs/screenshots/home.png" alt="Home: a rotating banner of new titles, library cards and Plex's rows"></td>
    <td><img src="docs/screenshots/library.png" alt="A library page: sorting, Unwatched and genre filters, and an A–Z jump"></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/sound.png" alt="The car player's Sound panel: Film, Boost and Night, and the sound tracks"></td>
    <td><img src="docs/screenshots/subtitles.png" alt="The car player's Subtitles panel, with a forced track turned on by itself"></td>
  </tr>
</table>

<sub>From a made-up demo library.</sub>

## How it works

```
                                   ┌───────────────── FSP (Node.js) ─────────────────┐
  Plex Media Server ──── file ────►│ ffmpeg: iGPU decode → scale → H.264 encode      │
  (your library)                   │         + MP2 sound, in one MPEG-TS stream      │
                                   └───────────────────────┬─────────────────────────┘
                                                           │ HTTP, straight from ffmpeg
                                   ┌───────────────────────▼─────────────────────────┐
                                   │ Tesla browser                                   │
                                   │   JSMpeg + h264.js → <canvas>  (picture)        │
                                   │   JSMpeg MP2 decoder → Web Audio  (sound)       │
                                   └─────────────────────────────────────────────────┘
```

- **One stream for picture and sound.** The MPEG-TS carries both. JSMpeg splits them: the picture is drawn on a canvas and the sound plays through Web Audio, and each picture is shown when the sound reaches it, so the two stay within a frame of each other. Drive mode only pauses media *elements*, and neither of these is one.
- **H.264 for the car.** Constrained baseline from the iGPU's low-power encoder, a keyframe every second, sizes in multiples of 16. In the car, `public/h264.js` decodes it with WebCodecs (the car's hardware decoder) when the browser has it, and otherwise with [tinyh264](https://github.com/udevbe/tinyh264) (WebAssembly, in a worker).
- **MPEG-1 as the fallback**, for a server without a working iGPU encoder (FSP test-encodes a few frames at startup to find out) or a car that can't keep up with H.264. MPEG-1 is encoded on the CPU, so each MPEG-1 stream costs about six H.264 ones.
- **Everywhere else**, Plex's own HLS plays in a normal `<video>` through FSP. Plex sends the file as-is when the device can play it, or transcodes it.

### Server load

About **6% of one CPU core per car stream**, sound included, flat as streams are added: the iGPU does the decoding, scaling and encoding, and ffmpeg writes each stream straight into the car's connection, so FSP's own process does nothing per stream. Measured on an Intel N150 mini PC (Alder Lake-N iGPU), 720p H.264 streams from HEVC films, each a separate viewer:

| Streams at once | FSP CPU in all | Per stream |
|---|---|---|
| 1 | 6.1% of one core | 6.1% |
| 2 | 12.4% | 6.2% |
| 4 | 24.7% | 6.2% |
| 6 | 37.4% | 6.2% |

A Watch Party stream costs about 7%, as FSP passes it on to each car in the party, but it's one stream however many cars join.

The iGPU itself tops out at about 8 such streams alongside a Plex hardware transcode; beyond that its driver refuses new jobs.

`MAX_STREAMS` sets the limit (counted in H.264 streams; an MPEG-1 stream counts as 6). A Watch Party counts once, however many cars are in it.

## Requirements

- A **Plex Media Server** you own, and its URL as seen from FSP (`http://127.0.0.1:32400` when both run on the same host).
- **Docker** (or Node.js 20+ with ffmpeg).
- **HTTPS.** The car's browser only offers its video decoder (WebCodecs) to secure pages, so FSP needs to sit behind a reverse proxy with a certificate (nginx, Caddy, Traefik, Nginx Proxy Manager…), with response buffering off.
- **Recommended: an Intel iGPU** (VA-API, `/dev/dri`) for H.264. Without one, every car stream is MPEG-1 and costs much more CPU.

## Quick start

1. Make a folder for FSP and its data:

   ```bash
   mkdir -p fsp/data && cd fsp
   ```

2. Create `docker-compose.yml` in it (adjust the render group ID; `getent group render` shows it):

   ```yaml
   services:
     fsp:
       image: ghcr.io/jbuxxy/fsp:stable
       container_name: fsp
       restart: unless-stopped
       network_mode: host            # reach Plex at 127.0.0.1:32400; FSP listens on :8742
       user: "1000:1000"
       group_add:
         - "992"                     # your host's render group, for the iGPU
       devices:
         - /dev/dri:/dev/dri
       environment:
         PLEX_URL: http://127.0.0.1:32400
         HWACCEL: vaapi              # leave empty for no iGPU
         MAX_STREAMS: 6
         TZ: America/Denver
       volumes:
         - ./data:/data              # the claim and sessions (they hold Plex tokens)
   ```

3. Start it:

   ```bash
   docker compose up -d
   docker logs fsp    # "iGPU H.264 encoding works…" when VA-API is set up right
   ```

   **Images.** `:stable` is the latest release (one is cut each night when there are changes, versioned `YYYY.M.N`). `:latest` follows `main`. `:2026.10.1` and the like pin a release. To build from source instead, clone the repo and use `build: .` in place of `image:`.

4. Point your reverse proxy at `http://<host>:8742`, with buffering off and long timeouts. For nginx:

   ```nginx
   location / {
       proxy_pass http://127.0.0.1:8742;
       proxy_http_version 1.1;
       proxy_set_header Host $host;
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       proxy_set_header X-Forwarded-Proto $scheme;
       proxy_buffering off;
       proxy_read_timeout 3600s;
   }
   ```

5. Open your FSP address and **sign in with the Plex account that owns the server**. That claims it. Then share the address with the people your Plex server is shared with.

In the car, open the address in the browser. The car signs in with a code you enter at **plex.tv/link** on your phone. Add it as a favourite for next time.

### Configuration

| Variable | Default | |
|---|---|---|
| `PLEX_URL` | `http://127.0.0.1:32400` | The Plex server to claim and stream from |
| `HWACCEL` | *(empty)* | `vaapi` to decode and encode on an Intel iGPU |
| `VAAPI_DEVICE` | `/dev/dri/renderD128` | |
| `MAX_STREAMS` | `3` | Canvas streams at once, in H.264 units (MPEG-1 counts 6; the first stream always fits) |
| `USER_STREAMS` | `2` | Streams each person may have at once, FSP and Plex's own apps together (`0`: no limit; the owner has none). Needs the owner signed in to FSP |
| `REMOTE_MAX_KBPS` | `8000` | Bitrate cap for viewers outside your network (match Plex's remote streaming limit) |
| `PORT` | `8742` | |
| `PUBLIC_URL` | *(from the request)* | FSP's public address, if the proxy doesn't pass the right host |
| `TRUST_PROXY` | `loopback, uniquelocal` | Which proxies' `X-Forwarded-*` headers to trust |
| `PARTNER_SECRET` | *(empty)* | Shared secret for [Frunk](https://github.com/jbuxxy/frunk) Watch Party; empty turns the partner API off |
| `DATA_DIR` | `/data` | Where the claim and sessions are kept: a SQLite file, `fsp.db` (built into Node), with the key that seals the sessions' Plex tokens (`secret.key`) |
| `DATABASE_URL` or `DATABASE_URL_FILE` | *(empty)* | Optional Postgres instead of the SQLite file. Sessions are still sealed with the key in `DATA_DIR` (or `FSP_SECRET_KEY_FILE`), which never goes in the database |
| `FSP_SECRET_KEY_FILE` | *(empty)* | A file with 32 random bytes (64 hex characters) that seals the sessions' Plex tokens; without it, `DATA_DIR/secret.key` is made on first start |

## Access

- **Claim.** The first sign-in by the account that **owns** the Plex server claims FSP. Nobody else can claim it.
- **Who gets in.** After that, anyone the Plex server is shared with. Access is checked against plex.tv again every day, so removing a share in Plex also removes them from FSP.
- **What they see.** Everyone browses and streams with their own Plex access, so they only see what you share with them.
- **Plex Home.** If your account has Plex Home profiles, **Switch profile** in the account menu changes to one (with its PIN, if it has one), and FSP then browses and keeps watch history as that profile.
- **Reset.** Stop FSP, then delete the `state` row of the `settings` table (or, with SQLite, all of `data/fsp.db`) to claim again, or empty the `sessions` table to sign everyone out.

## In the car

- **Signing in.** The car shows a code straight away; enter it at **plex.tv/link** on your phone. (The car's browser never goes off to Plex's own site.) On a phone or computer, **Sign in with Plex** works too, and finishes in whichever browser Plex sends you back to.
- **Quality** comes from the car's model: 1080p on newer cars (AMD Ryzen), 720p on older ones (Intel Atom), or whatever you pick by hand. It doesn't change by itself. MPEG-1 is only for a car that can't decode H.264 at all, and stops at 720p.
- **Sound.** Movie mixes are made for cinemas and play quiet in a car, so FSP folds surround down with the dialogue channel at full level and evens out the loud and quiet parts: **Boost** by default, **Night** to tame the loud parts further, or **Film** for the mix as it is. The sound button next to the subtitles picks the mode and the sound track. The car's browser can't decode cinema formats (AC3, DTS, TrueHD) and its player only plays MP2, so sound is always re-encoded, at 192 kbps.
- **Subtitles.** Text tracks (SRT, ASS and the like, in the file or beside it), drawn by the car over the picture, English first in the list. Picture-based tracks (Blu-ray PGS) aren't offered. A track inside the video is read out once (it takes a few seconds on a big film) and kept for an hour. **Forced subtitles automatically** (on by default) shows a forced track in your sound track's language even with subtitles off.
- **Scrubbing** shows Plex's preview pictures above the bar, for titles Plex has made them for.
- **Buffer.** FSP sends the first 60 seconds (20 on older cars) at once, then real time, and the car stops downloading when it has that much in hand, so a tunnel or a dead zone on mobile data doesn't interrupt the picture or the sound. If the connection breaks off (or FSP restarts), the car keeps playing what it has and quietly carries on with a stream from where its data ends; its timestamps run on the title's timeline, so the two join up. When the car can't keep up (the buffer draining on a slow connection, or the decoder falling behind), a small notice offers the next quality down; it never switches by itself. The sound waits compressed and is decoded only a few seconds before it's heard, so a minute in hand costs the car about 1 MB of sound, not 23. (A Watch Party is live, so party cars keep a smaller buffer that grows with the gaps they meet.)
- **Car notes.** After the first minute of each title (at most every 20 minutes), and if a car ever can't decode in time, FSP saves a short note: the car's GPU, decoder, quality, frame rate, sound, and how the picture and sound timing stood. The server's owner sees them by car, one card each, on the Car check page at `/probe/decode.html`, with what each person is playing right now, an on-demand check of what a car can play, a way to link one person's two names (FSP's and a Frunk party's), and **Play like a Tesla**: your own phone or computer plays as a Ryzen car would, with a live readout and a Start test that records its readings to `data/probe-reports/phone-test.jsonl`. Everyone else gets a 404.
- **On a computer**, `?player=canvas` forces the car's player, and `?h264=wasm`, `?h264=webcodecs` or `?h264=off` (MPEG-1) forces a decoder, for testing.

## Watch Party with Frunk

[Frunk](https://github.com/jbuxxy/frunk) is a home screen for the Tesla browser with Watch Party. With `PARTNER_SECRET` set on both, a Plex party plays in the cars through FSP:

- **One stream per party.** One encode per stretch of the party (a pause or seek starts the next), shared by every car in it. A car that would take 720p shares a 480p stretch that's already running, rather than start a second encode.
- **In step.** A stretch starts ahead of the party by FSP's measured start-up time, so its cars are within about a second of the party's phones. Cars that join later start at the last keyframe.
- **Straight from FSP.** With `FSP_PUBLIC_URL` set in Frunk, Frunk gets each car a one-time ticket (random, single use, valid for a minute) and the car streams from FSP's public address at `/car/<ticket>`, so Frunk passes no video on. That address has to be reachable from the cars.
- **Server to server only.** The partner API takes the shared secret and refuses anything that came through the reverse proxy, so it only answers on your network.

## Development

```bash
npm install
npm start      # PLEX_URL=… npm start
npm test
```

The tests run FSP against a stand-in Plex and plex.tv (`test/helpers.js`) and a stand-in `ffmpeg` (`test/bin/ffmpeg`) that streams video packets and can fail like a broken iGPU, so they need no Plex server, GPU or ffmpeg.

`docker logs fsp` shows each stream with its codec and whether it's decoding on the iGPU (`vaapi`) or the CPU (`software`).

## Credits

- [tesla-video-drive](https://github.com/madpowah/tesla-video-drive) by madpowah (MIT): the canvas approach, and the browser probe at `/probe/`.
- [JSMpeg](https://github.com/phoboslab/jsmpeg) by Dominic Szablewski, packaged as [@cycjimmy/jsmpeg-player](https://github.com/cycjimmy/jsmpeg-player) (MIT).
- [tinyh264](https://github.com/udevbe/tinyh264) by Erik De Rijcke, from h264bsd by Sam Leitch (Apache-2.0).
- [hls.js](https://github.com/video-dev/hls.js) (Apache-2.0).

Plex is a trademark of Plex, Inc. Tesla is a trademark of Tesla, Inc. This project is not affiliated with either.

## License

[MIT](LICENSE). Bundled libraries keep their own licenses (see above and `public/vendor`).

---

**One more time: don't watch while you drive.** Park, charge, or hand it to a passenger. 🚗
