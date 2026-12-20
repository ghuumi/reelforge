# Contributing

Thanks for your interest in Reelly?. Please read the [LICENSE](LICENSE) first: the project is source-available, not open source.

## Setup

```sh
npm install
npm run dev     # dev server
npm test        # unit tests
npm run build   # type-check and production build
```

See the [technical documentation](docs/README.md) for the architecture and the [Development](README.md#development) section for Android builds.

## Making a change

1. Branch from `main` and keep each change focused.
2. Add or update tests for behavior you change, next to the code they cover.
3. Run `npm test` and `npm run build` before opening a pull request.
4. Update the documentation under `docs/` when you change how a subsystem works.
5. Write the commit title as a short imperative sentence describing the change, and fill in the pull request template.
