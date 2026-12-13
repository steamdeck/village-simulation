# Oracle Cloud free-tier setup — village simulation, 24/7

Takes ~20 minutes. You need: an Oracle Cloud account (free tier), i.e. an ARM VM
(`VM.Standard.A1.Flex`, up to 4 OCPUs / 24 GB free), Ubuntu 22.04+.

## 1. Create the VM

1. Console → Compute → Instances → Create instance.
2. Image: **Ubuntu 22.04** (or newer). Shape: **VM.Standard.A1.Flex** (free-tier eligible).
3. Add your SSH public key (generate with `ssh-keygen -t ed25519` if you don't have one).
4. Create. Note the **public IP**, e.g. `129.213.x.x`.

```bash
ssh ubuntu@YOUR_IP
```

## 2. Install Node.js

```bash
sudo apt update && sudo apt install -y nodejs npm git
node --version   # want v18+
```

(Ubuntu's repo Node is fine. For newer: `curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -` then install `nodejs`.)

## 3. Get the code

```bash
cd ~
git clone https://github.com/YOUR_USER/village-simulation.git village
cd village
npm install --no-bin-links
cp .env.example .env
nano .env   # paste your OpenRouter key (free at https://openrouter.ai/keys)
```

## 4. Run under pm2 (survives reboots)

The repo ships `start.sh` (watchdog: auto-restart + rollback on bad self-evolution).
pm2 keeps it alive across reboots:

```bash
sudo npm i -g pm2
pm2 start start.sh --name village --interpreter bash
pm2 save
pm2 startup   # run the command it prints (with sudo)
```

Handy commands:

```bash
pm2 logs village     # watch the log
pm2 restart village
pm2 stop village
```

## 5. Open port 3000 (TWO places — this is the step everyone misses)

**A. Oracle console (VCN security list):**
VCN → your VCN → Security Lists → Default → Add Ingress Rule:
Source `0.0.0.0/0`, protocol TCP, port `3000`, stateless off.

**B. On the VM itself (iptables):**

```bash
sudo iptables -I INPUT -p tcp --dport 3000 -j ACCEPT
sudo apt install -y iptables-persistent   # keeps the rule after reboot
sudo netfilter-persistent save
```

Visit `http://YOUR_IP:3000`.

## 6. HTTPS / password (optional, recommended)

Use nginx as a reverse proxy so WebSocket upgrade headers pass through:

```bash
sudo apt install -y nginx apache2-utils
sudo htpasswd -c /etc/nginx/.htpasswd villager   # password prompt
```

`/etc/nginx/sites-available/village`:

```nginx
server {
  listen 80;
  server_name YOUR_DOMAIN_OR_IP;
  location / {
    auth_basic "village";
    auth_basic_user_file /etc/nginx/.htpasswd;
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
  }
}
```

```bash
sudo ln -s /etc/nginx/sites-available/village /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

For real HTTPS: point a domain at the IP, then `sudo apt install certbot python3-certbot-nginx && sudo certbot --nginx`.

## 7. Updates & backups

**You don't need to do anything.** The watchdog checks GitHub every 10 minutes
and restarts into new code by itself (graceful handover: it saves the village
first). Evolutions the village wrote itself are committed locally and rebased
under your commits — it keeps its own changes AND yours. If a rebase ever
conflicts, the update aborts, the tree is restored, and it retries next time.

Manual, if you ever want it:

```bash
cd ~/village
git pull          # new code
npm install       # if package.json changed
pm2 restart village
```

**Backup the village:** copy `state.json` (+ `memory.json`, `evolution.json`) somewhere safe —
that IS the village. Delete `state.json` to start over. `backups/` holds the last 20
code versions from self-evolution.

## 8. Costs & limits

- ARM free tier: 4 OCPUs / 24 GB RAM total, 200 GB boot volume — this sim uses a
  fraction of one CPU and ~100 MB RAM.
- Always-Free egress: 10 TB/month outbound. A viewer uses ~KB/s.
- OpenRouter `:free` models cost nothing; the key is only for rate-limit identity.
- Your Always-Free resources survive as long as the account stays active (Oracle
  may reclaim idle instances — the 24/7 sim + occasional viewing counts as usage).

## 9. Troubleshooting

| Symptom | Fix |
|---|---|
| Page won't load | Check BOTH firewall spots (§5); `curl localhost:3000` on the VM |
| Live but stale | Hard refresh; check `pm2 logs village` for crash loops |
| "last call failed, rules hold" | Free-model rate limit — sim continues on rules, retries next cycle |
| Evolution stuck failing | `cat evolution.json`; circuit breaker stops after 3 — delete the file's `consecutiveFailures` or wait; restore `backups/` manually if needed |
| Port in use | `PORT=3001 pm2 start ...` or kill the old process |
