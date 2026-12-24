# Poller host units

Reference copies of the user systemd units that run `scripts/poll-all.sh`. The script polls Telegram and Google Messages. It does not send.

Install on the poller host (the checkout is `~/Projects/social-hub`):

```bash
mkdir -p ~/.config/systemd/user
cp deploy/ship/social-hub-poll.service deploy/ship/social-hub-poll.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now social-hub-poll.timer
```

`EnvironmentFile=%h/Projects/social-hub/.env` loads the database URL. The unit file has no secrets. `poll-all.sh` also passes `--env-file=.env` to node.

The timer's cadence is `OnUnitActiveSec=10min`. `OnStartupSec=2min` schedules the first run after the user session starts. A poll can outlive 10 minutes (`timeout` 540s then 900s in the script); `TimeoutStartSec=1600` lets those finish, and systemd will not start a second oneshot while the first is still active.
