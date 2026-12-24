# CLAUDE.md - Project Guidelines

## Build/Test Commands
- `npm start` - Start development server
- `npm run build` - Build for production
- `npm run typecheck` - Check types
- `npm test` - Run unit tests
- `npm run test:e2e` - Run the real app against test pages (needs ImageMagick, and a display or `xvfb-run`)
- `npm run lint` - Run ESLint
- `npm run format` - Fix ESLint issues automatically
- `npm run clean` - Clean build artifacts and node_modules

## Code Style
- Indentation: 4 spaces
- Quotes: Double quotes
- Semicolons: Required
- Max line length: 140 characters
- No comma dangle
- Imports ordered: builtin > external > internal
- Camelcase naming convention
- Explicit member accessibility in TypeScript
- Error handling: Use try/catch with console.error

## TypeScript
- Types used by both main and renderer are in `shared/types.ts`, including the calls each UI view may make
- Use 'as const' for immutable objects
- Prefer explicit types over 'any'

## Security
- Websites load in views without a preload script. Only the toolbar and sidebar get `window.nohands`
- API keys stay in the main process
- The agent sees pages only through screenshots. Don't give models page content or structure
- A workflow step's model may only be sent that step's own inputs. `test/workflows.test.ts` checks this
- Don't let Electron's `net.fetch` follow redirects on requests with a token. It passes the token on to other servers

## CI
- Don't add GitHub Actions or other hosted CI. GitHub only stores the code; build and test locally before pushing.
