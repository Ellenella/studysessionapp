# studysessionapp

A private virtual study room for 2–4 friends: group video, a shared Pomodoro timer, chat, flashcards and a personal checklist. It is plain HTML, CSS and JavaScript, with no build step, backend or database.

## Run it

Camera and microphone access needs HTTPS or `localhost`, so serve the folder instead of opening the file:

```
npx serve
```

or `python -m http.server 8000`, then open the address it prints. To try it alone, open the invite link in a second browser window.

## Publish on GitHub Pages

1. Push the files to the `main` branch.
2. In the repository, open **Settings > Pages**.
3. Choose **Deploy from a branch**, then `main` and `/ (root)`.

The app will be at `https://<username>.github.io/studysessionapp/`.

## Use it

1. Enter a nickname and choose **Create room**.
2. Choose **Copy invite link** and send it to your friends.
3. Turn on your camera or microphone when you want them. You join with both off.

- **Focus mode** turns everyone's microphone off, enlarges the timer and stops chat pop-ups.
- **Collaborate mode** lets people unmute. Microphones stay off until each person turns theirs on.
- Anyone in the room can change the mode or control the timer.
- Sharing your screen replaces your camera picture until you stop. Screen audio is not shared.

## How it works

**Rooms.** Each room has four fixed peer IDs ("seats"). You claim the first free seat on the public PeerJS server, then connect directly to the others. There is no host, so the room keeps working when anyone leaves, including its creator.

**Timer.** The timer state has a version number that goes up with each user action, and the highest version is authoritative. Messages carry the time remaining, which each device converts to its own end timestamp, so differing clocks do not matter. Received updates are never re-broadcast, which rules out message loops. When a phase ends, every device works out the next one by itself.

**Reliability.** Pings every 4 seconds detect lost connections and outdated state. A lost participant shows as reconnecting for 30 seconds before being removed. If two people connect to each other at once, both keep the same connection and close the duplicate. Every incoming message is checked against a strict format.

**What is stored.** Your browser's localStorage keeps your nickname, theme, sound and timer preferences, checklist, TURN settings, and flashcards for your five most recent rooms. Chat is not saved, and people who join late do not see earlier messages.

**Privacy.** Video, audio and messages travel directly between browsers (or through a TURN server, if you add one), encrypted by WebRTC. The PeerJS server only introduces browsers to each other. Anyone with the invite link can join, and participants' browsers learn each other's IP addresses.

## TURN servers

The app uses Google's public STUN servers by default. That is enough for many home networks, but **no TURN server is included**. Without one, some people on school, office or mobile networks will not be able to connect. (PeerJS's own free TURN addresses no longer resolved when checked in December 2026.)

If someone cannot connect, get TURN credentials from a hosting provider or run [coturn](https://github.com/coturn/coturn), then either:

- enter them in **Settings** in the app, where they stay in that browser (the person who has trouble connecting should do this first), or
- add them to `CONFIG.iceServers` at the top of `app.js`. In a public repository, everyone can read and use those credentials.

## Testing

Tested in December 2026 with automated desktop Chrome on one Windows computer, using the live PeerJS server and Chrome's simulated camera, microphone and screen:

- Four people joining almost at once, with no duplicate connections, and a fifth refused
- Camera, microphone, mute and screen sharing reaching the other participants
- Timer start, pause, reset, skip, durations and phase changes, including four simultaneous clicks
- Chat, flashcard edits and deletions, and state for people who join late
- Leaving, reloading, a killed browser, a dead data or media connection, and loss of the PeerJS server
- Invalid messages, blocked permissions, a blocked CDN and joining while offline
- Layout at desktop and phone sizes

### Still needs separate devices

- [ ] Two different home networks
- [ ] A phone on mobile data with a computer on Wi-Fi
- [ ] A school or office network, with and without TURN
- [ ] TURN relaying (only the settings were tested, not a real server)
- [ ] Real cameras and microphones, including echo without headphones
- [ ] The real screen-share picker, and stopping from the browser's own bar
- [ ] Firefox, Safari, and iPhone and Android browsers
- [ ] Locking a phone or putting a laptop to sleep mid-session, then returning
- [ ] Four people with cameras on for a full session, watching heat and bandwidth

## Known limits

- New connections depend on the free public PeerJS server. If it is down, existing calls continue but nobody new can join.
- Each person uploads video to every other person, so four cameras need a reasonable upload speed.
- Most phone browsers cannot share a screen.
- After a crash, a seat can stay reserved for up to about a minute.
