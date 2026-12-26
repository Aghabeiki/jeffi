# Jeffi

Talk to your Home Assistant like you'd text a friend: "is the back door locked?", "turn everything off downstairs",
"why didn't the heating come on this morning?" Jeffi looks it up or does it. For anything that matters, like unlocking
a door, it checks with you first.

If you run servers at home, it can help with those too.

![Jeffi asks before it unlocks the front door](docs/images/approval.png)

## Install

[![Add the Jeffi repository to your Home Assistant](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2FAghabeiki%2Fjeffi)

1. Use the button above. Or, in **Settings → Apps → App store**, open the menu, choose **Repositories**, and add
   `https://github.com/Aghabeiki/jeffi`.
2. Install **Jeffi**, start it, and open its web UI.
3. Go to **Settings → Models** and add an API key, or point it at a model you run yourself.

You need Home Assistant OS on a 64-bit machine. The [app guide](jeffi/DOCS.md) has the rest.

### Docker

No Home Assistant OS? This works too:

```sh
docker run -d --name jeffi --restart unless-stopped \
  -p 127.0.0.1:7420:7420 -v jeffi-data:/data \
  ghcr.io/aghabeiki/jeffi:latest
```

Open <http://127.0.0.1:7420> right away, because the first person to open it becomes the admin. Then connect your home
under **Settings → Home Assistant** with a long-lived access token.

Want it on your phone? Use a VPN or [a reverse proxy](docs/REFERENCE.md#behind-a-reverse-proxy--tunnel). Please don't
open the port to the internet.

## Good to know

Jeffi is new, and AI gets things wrong. Read what it asks before you tap yes, and keep backups.
[Privacy and safety](docs/SAFETY.md) says what is stored, what is sent to the AI model, and what Jeffi can't protect you from.

Most of Jeffi's code and documentation was written by AI tools, directed and tested by its maintainer.

It isn't an official Home Assistant project.

[Everything it can do](docs/REFERENCE.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) ·
[Report a security problem](SECURITY.md) · [Apache-2.0](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
