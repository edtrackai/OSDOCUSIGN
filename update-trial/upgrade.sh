#!/usr/bin/env bash
# The real update from one version to the next with Docker, as the README says, on a GitHub machine: upgrade.sh OLD NEW
set -euo pipefail
here=$PWD/update-trial; T=$RUNNER_TEMP/up; git clone -q "$PWD" "$T"; cd "$T"; git checkout -q "$1"; old=$1 new=$2
ready() { for _ in $(seq 60); do curl -fsS http://localhost:3000/readyz >/dev/null 2>&1 && return; sleep 1; done; docker compose logs --tail 30 app; return 1; }
key() { docker compose exec -T app node dist/index.js create-key "$1" "Key" documents:write,documents:read,requests:write,requests:read,webhooks:manage"${2:-}" | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).plaintext'; }
bash scripts/compose-demo.sh > "$here/demo.txt" 2>&1 || { tail -40 "$here/demo.txt"; exit 1; }
echo "OLD $old: one command, signed document: fine"
set -a; . ./.env; set +a
account=$(docker compose exec -T app node dist/index.js create-account "Trial")
export API_KEY; API_KEY=$(key "$account" ,templates:read,templates:write,sessions:create)
cp "$here/step.mjs" "$here/step-run.mjs"; node "$here/step.mjs" before "$here/state.json"
git checkout -q "$new"; docker compose stop app; docker compose build app > "$here/build.txt" 2>&1 || { tail -30 "$here/build.txt"; exit 1; }
docker compose run --rm -e ADMIN_DATABASE_URL app migrate 2>&1 | tail -2
docker compose up -d app; ready; node "$here/step.mjs" after "$here/state.json"
pnpm install --frozen-lockfile >/dev/null; rm -rf dist/demo
if [ -f examples/pdf-signer/certificate.cnf ]; then
  echo "== the guide for the PDF signature, word by word"
  ( umask 077; openssl req -x509 -newkey rsa:3072 -sha256 -days 1825 -nodes -config examples/pdf-signer/certificate.cnf -keyout seal.key -out seal.pem 2>/dev/null )
  echo "PDF_SIGNING_CERTIFICATE=$(openssl base64 -A -in seal.pem)" >> .env
  echo "PDF_SIGNING_KEY=$(openssl base64 -A -in seal.key)" >> .env
  docker compose up -d app; ready
  sudo apt-get -qq update; sudo NEEDRESTART_MODE=l apt-get -qq install -y poppler-utils >/dev/null 2>&1
fi
docker compose up -d --force-recreate mail 2>&1 | tail -1; sleep 5
API_KEY=$(key "$(docker compose exec -T app node dist/index.js create-account "After")") node examples/outside-client/compose-demo.mjs
echo "NEW $new: signed document: fine"; ls dist/demo
if [ -f seal.pem ]; then
  for f in sealed certificate; do echo "== $f.pdf"; pdfsig -nocert "dist/demo/$f.pdf"; done
  (cat dist/demo/sealed.pdf; echo; echo "% added") > changed.pdf; echo "== with something added"; pdfsig -nocert changed.pdf || true
  docker compose logs app | grep -i "pdf_sign" || echo "no warning in the log"
fi
echo "== going back to $old on the same database"
git checkout -q "$old"; docker compose stop app; docker compose build app > "$here/build2.txt" 2>&1
docker compose up -d app; sleep 20
if curl -fsS http://localhost:3000/readyz >/dev/null 2>&1; then echo "the old version runs on the new database"; else echo "the old version refuses to run:"; docker compose logs --tail 4 app; fi
echo "UPDATE TRIAL FINISHED"
