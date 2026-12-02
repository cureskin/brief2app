# Non-functional requirements checklist

The researcher walks every item. For each, decide whether the brief needs it; if yes,
emit a gap item with `source: checklist`. Cite evidence when a comparable product shows it.

- [ ] **Authentication**: sign-up, login, password reset, session lifetime, MFA (who must use it)
- [ ] **Authorization model**: roles, permissions, tenant boundaries, admin vs member
- [ ] **Audit logging**: who did what, when; export; retention; tamper resistance
- [ ] **Privacy and data deletion**: account deletion, data export (GDPR/DPDP/CCPA), consent
- [ ] **Retention**: how long each data class is kept; legal hold
- [ ] **Accessibility**: WCAG 2.2 AA; keyboard navigation; screen readers; contrast
- [ ] **i18n**: locales, timezones, currency, number/date formats, RTL
- [ ] **Rate limiting and abuse**: per-user/IP limits, bot protection, spam
- [ ] **Observability**: structured logs, metrics, tracing, alerts, health endpoints
- [ ] **Backup and DR**: RPO / RTO targets, restore drills
- [ ] **Multi-tenancy**: isolation model, noisy neighbours, per-tenant config
- [ ] **Data migrations**: schema evolution, zero-downtime, rollback
- [ ] **Empty, error and offline states**: first-run, no data, network loss
- [ ] **Notifications**: email/SMS/push/in-app, preferences, unsubscribe
- [ ] **Import / export**: CSV/JSON, bulk operations, limits
- [ ] **Failure modes**: dependency outage, partial writes, retries, idempotency keys
- [ ] **Performance**: latency targets (p95), throughput, page weight
- [ ] **Security**: OWASP Top 10, secrets handling, dependency scanning
