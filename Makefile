# Amicite · 兰言 统一入口（独立 NAS / Docker 容器化部署）
# 用法: make run-allinone / build / run / stop / test / build-client / bump [V=patch|minor|major|X.Y.Z] / fnos-fpk / logs / clean

SHELL := /bin/bash
PORT ?= 20385

.PHONY: build build-client bump sync-version fnos-fpk run run-allinone stop lint test logs clean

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

run-allinone:
	bash ./scripts/start-local-docker.sh

stop:
	@for p in 20385 20386 20365 20367; do \
		pids="$$(lsof -nP -iTCP:$$p -sTCP:LISTEN -t 2>/dev/null || true)"; \
		if [ -n "$$pids" ]; then kill -TERM $$pids 2>/dev/null || true; fi; \
	done
	docker compose -f deploy/local/docker-compose.yml down 2>/dev/null || true
	docker compose down 2>/dev/null || true
	docker rm -f amicite amicite-local amicite-app amicite-protocol 2>/dev/null || true

logs:
	docker logs -f amicite 2>/dev/null || docker compose -f deploy/local/docker-compose.yml logs -f

clean:
	rm -rf deploy/data .cache
