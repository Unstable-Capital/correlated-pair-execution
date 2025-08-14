# FILES
All files are append only. `swapFilePath` and `LIDO_FILE` are intended as raw data collection with original timestamps. `cleanFilePath` is intended as a log with data aggregated by and timestamps rounded to the nearest latest minute. `cleanFilePath` may also contain duplicated records, because minute-level aggregated data can be updated during the minute, for example, when a new Swap arrives.
- `swapFilePath`: contains indexed historical Swap events from TheGraph and Swap events from WebSocket (so variables aren't exactly the same but the variables needed for analysis are always present)
- `LIDO_FILE`: contains indexed historical Lido Transfer events from TheGraph and `getTotalShares()` and `getTotalEthers()` calls from the Lido contract on each minute and on each Swap event.
- `cleanFilePath`: contains cleaned historical Swap and Lido data aggregated over each minute and then merged. If a minute doesn't contain a Swap, price is taken from the latest minute with data and volume are set to zero. If a minute doesn't contain a Lido record (either Transfer from historical data or `get` calls from Lido contract collected on each minute and on Swap), price and amount are all taken from the latest minute with data.

## Sample configuration and offline tests

Portfolio copy. Trading CSVs outside the test fixtures contain column headers only. Supply your own configuration and endpoints for the operations you intend to run. Research paths are relative to the repository root. Local fork tests that use a signer read a disposable local Anvil key from `ANVIL_TEST_PRIVATE_KEY`. Never supply a funded key to local test suites.
