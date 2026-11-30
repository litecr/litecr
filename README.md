# pr-review-bot

An LLM-powered pull request reviewer that posts as a GitHub App. Webhooks land on a Cloudflare Worker,
which schedules each review on a pluggable provider: a self-hosted runner (Docker or Node, outbound
connections only) or GitHub Actions.

Status: under construction. See [docs/DESIGN.md](docs/DESIGN.md).

## License

MIT
