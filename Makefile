# Amicite · 兰言 统一入口
# 用法: make build / run / stop / test / build-client / bump [V=patch|minor|major|X.Y.Z] / fnos-fpk / logs / clean

SHELL := /bin/bash
PORT ?= 20385

.PHONY: build build-client bump sync-version fnos-fpk run stop lint test logs clean

build-client:
	cd app/client && npm run typecheck && npm run build

bump:
	./scripts/bump-version.sh $(or $(V),patch)

sync-version:
	./scripts/bump-version.sh --sync-manifest

fnos-fpk:
	./scripts/build-fpk.sh

lint:
	cd app && npm run lint

test:
	cd app && npm run typecheck && npm run lint && npm test
	cd app/client && npm run typecheck && npm test

build:
	./scripts/build.sh

run: build
	./scripts/run.sh $(PORT)

stop:
	docker compose -f deploy/local/docker-compose.yml down 2>/dev/null || true
	docker compose down 2>/dev/null || true
	docker rm -f amicite-app amicite-protocol 2>/dev/null || true

logs:
	docker compose -f deploy/local/docker-compose.yml logs -f

clean:
	rm -rf deploy/data .cache
