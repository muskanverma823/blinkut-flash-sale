# Windows Quick Start (Beginner Friendly)

## What you need

1. **Docker Desktop** for Windows: https://www.docker.com/products/docker-desktop/
2. **Git for Windows** (only needed to publish to GitHub): https://git-scm.com/download/win
3. **VS Code**: https://code.visualstudio.com/ (already installed if you are following the setup chat)

Node.js is not required on your Windows host for the Docker-based run. The Docker image uses Node.js 22 inside the container.

## A. Install Docker Desktop

1. Download Docker Desktop for Windows from the official link above.
2. Run the installer. Keep the WSL 2 backend option selected if offered.
3. If the installer asks to enable WSL 2 or restart Windows, follow those prompts.
4. Open Docker Desktop and wait until it says the engine is running.
5. Open PowerShell and check:

```powershell
docker --version
docker compose version
```

If either command is not recognised, restart Windows and reopen PowerShell. If Docker reports that WSL needs an update, run `wsl --update` in an Administrator PowerShell window, then restart.

## B. Open the project

1. Extract `blinkut-flash-sale.zip`.
2. In VS Code choose **File → Open Folder**.
3. Select the extracted `blinkut-flash-sale` folder (the one containing `docker-compose.yml` and `package.json`).
4. In VS Code choose **Terminal → New Terminal**.

## C. Start the complete local stack

In the VS Code terminal (PowerShell), run these commands one at a time:

```powershell
Copy-Item .env.example .env
```

If PowerShell says `.env` already exists, do not overwrite it. Then run:

```powershell
docker compose up --build
```

The first build downloads container images and npm packages, so it can take several minutes. Keep this terminal open. Wait for the services to finish starting; do not close Docker Desktop.

## D. Check the services

Open a second VS Code terminal and run:

```powershell
Invoke-RestMethod http://localhost:3001/health
Invoke-RestMethod http://localhost:3002/health
Invoke-RestMethod http://localhost:3003/health
```

Each should return JSON containing `ok: true`. If one fails, inspect the first terminal for the relevant service error.

Useful local pages:
- Catalog API: http://localhost:3001
- RabbitMQ management: http://localhost:15672 (guest / guest)
- Prometheus: http://localhost:9090
- Grafana: http://localhost:3005 (fresh local default admin / admin; change it if you keep using it)

## E. Run the oversell concurrency test

With the stack still running, in the second terminal:

```powershell
node tests/inventory-concurrency.test.js
```

Expected result ends with `PASS: successful reservations never exceeded available stock.` The exact number of successful reservations should not exceed the seeded stock of 25. Save a screenshot of the terminal output for the submission evidence.

## F. Stop the stack

Press `Ctrl + C` in the terminal running Compose, then run:

```powershell
docker compose down
```

To also delete the local database volume and reset demo data, use `docker compose down -v` (this permanently deletes the local demo database contents).

## Troubleshooting

- **Docker daemon not running:** open Docker Desktop and wait for the engine to start.
- **Port already allocated:** another program is using 5432, 6379, 5672, 3001, 3002, 3003, 3005, 9090 or 15672. Stop that program or change the port mapping in `docker-compose.yml`.
- **Database schema changes not applied:** the schema is loaded only when the Postgres volume is first created. For a disposable demo, run `docker compose down -v` and then `docker compose up --build`.
- **Build/npm download failure:** check internet connectivity, then retry `docker compose build --no-cache`.

## Submission honesty checklist

Before claiming the demo works, capture evidence for: all three health endpoints, the concurrency test PASS output, a successful reservation, and a checkout/payment outcome. Do not claim a live public deployment unless the deployed URLs have actually been tested. The default secrets in `.env.example` are for local demonstration only; replace them before any public deployment.
