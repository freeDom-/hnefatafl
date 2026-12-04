# Architecture decision records

Only decisions with continuing design consequences are recorded here. Each record
states the decision, context, consequences and what would justify revisiting it.

| Record | Decision |
| --- | --- |
| [Authoritative Python engine](adr-001-authoritative-engine.md) | One server-side rules/search authority; the browser never forks game semantics |
| [Analysis execution policy](adr-002-analysis-execution-policy.md) | Deployment, not the player, decides server vs browser analysis |
| [Online learning-rate adaptation](adr-003-online-learning-rate-adaptation.md) | Optional in-run HyperController, off by default |
| [Persistent offline authorization](adr-004-persistent-offline-authorization.md) | Verified cached resources plus a server-issued, bounded offline grant; neither alone authorizes execution |
| [King token design](king-token-design.md) | Selected carved-wood king concept; visual record only |

Historical phase handoffs and superseded proposals are not decision records. They
are preserved by Git history and summarised in release notes where relevant.
