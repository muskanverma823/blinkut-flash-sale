
#!/bin/sh
set -e

cd /app
unset PORT

node dist/catalog.js &
node dist/inventory.js &
node dist/checkout.js &
node dist/worker.js &

nginx -g "daemon off;" &
wait
