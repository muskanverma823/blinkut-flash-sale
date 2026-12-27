.PHONY: up down logs build test race
up:
	docker compose up --build -d
down:
	docker compose down
logs:
	docker compose logs -f
build:
	npm install && npm run build
test:
	npm test
race:
	node tests/inventory-concurrency.test.js
