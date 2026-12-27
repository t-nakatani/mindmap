// トピック整理の Worker（cf CLI が読む）。作りは apps/daily と同じ: ログインは Cloudflare Access、エージェントは /mcp（OAuth）。
import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	// 個人のアカウント。本体（../../cloudflare.config.ts）と同じ。
	accountId: "fc67326028bcf5bc787347b6a7173394",
	worker: {
		name: "topics",
		compatibilityDate: "2026-10-01",
		entrypoint: "src/worker.ts",
		observability: {
			enabled: true,
		},
		// ページ・manifest・service worker は静的アセット。/api/ とトピックのページ（/t/<id>）と OAuth は Worker が受ける。
		assets: {
			runWorkerFirst: ["/api/*", "/t/*", "/authorize", "/mcp", "/token", "/register", "/.well-known/*"],
		},
		// 人ごとのトピック。Access のメールアドレスごとに1つ。
		exports: {
			TopicStore: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			STORE: bindings.durableObject({
				worker: "topics",
				exportName: "TopicStore",
			}),
			ASSETS: bindings.assets(),
			// エージェント（/mcp）の OAuth のクライアント・許可・トークン
			OAUTH_KV: bindings.kv(),
			// Cloudflare Access のチームのドメインと、アプリの AUD タグ。無ければ API は 503（手元の 127.0.0.1 だけは認証なし）。
			ACCESS_TEAM_DOMAIN: bindings.secret(),
			ACCESS_AUD: bindings.secret(),
		},
	},
});
