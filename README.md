# NextSeason

NextSeason is an iPhone app that keeps track of the television shows you care about and lets you know when something changes.

Search for a show, add it to your Watchlist, and NextSeason quietly monitors it in the background. When a new season is announced or premiere information changes, the app can notify you — without requiring a NextSeason account.

NextSeason is developed by [Trial by Fyre, LLC](https://trialbyfyre.com).

## Screenshots

<table>
<tr>
<td align="center">
<strong>Search</strong><br><br>
<img src="Documentation/Post-MVP/Readme%20Screenshots/Search-Results.png" width="220">
</td>
<td align="center">
<strong>Show Details</strong><br><br>
<img src="Documentation/Post-MVP/Readme%20Screenshots/Show-Detail.png" width="220">
</td>
<td align="center">
<strong>Watchlist</strong><br><br>
<img src="Documentation/Post-MVP/Readme%20Screenshots/Watchlist.png" width="220">
</td>
</tr>
</table>

## Features

- Search for television shows using TheTVDB
- Track shows in a local Watchlist
- See current show, season, and next-episode information from TVMaze
- Receive local notifications when tracked show information changes
- Refresh tracked shows using iOS background app refresh
- Search and organize the Watchlist
- Export Watchlist data as CSV
- Recover Watchlist data when the persistent store cannot be opened
- Use the app with VoiceOver-friendly labels, actions, hints, and navigation
- Use the core app without creating a NextSeason account

The free tier can track up to three shows. NextSeason Plus removes that limit through monthly or annual StoreKit subscriptions. The app also supports optional consumable tips that do not unlock features.

## Engineering

NextSeason is written in Swift 6 and SwiftUI and currently targets iOS 18 and later.

The project uses:

- Swift 6
- SwiftUI
- SwiftData
- Swift Concurrency
- MVVM
- StoreKit 2
- BackgroundTasks
- UserNotifications
- Swift Testing for unit tests and XCUITest for UI tests
- SQLite for TheTVDB-to-TVMaze identifier mapping
- TheTVDB API
- TVMaze API
- Aptabase for a small whitelist of anonymous product analytics

The application separates feature views and view models from domain models, persistence, external API clients, purchase handling, notifications, analytics, and background refresh services.

Particular attention has been given to:

- Accessibility
- SwiftData schema evolution and persistence recovery
- Background refresh behavior
- StoreKit purchases and entitlement handling
- Notification behavior
- Failure and recovery paths
- Privacy-conscious analytics
- Testability
- Keeping external API models separate from application domain models

## Search and Data Sources

NextSeason uses TheTVDB and TVMaze for different parts of the application.

**TheTVDB** provides guest search results.

**TVMaze** is used for show details, season and episode information, Watchlist data, and ongoing Watchlist refreshes.

Because the rest of the application is keyed by TVMaze show IDs, search results need to be mapped from TheTVDB IDs into the TVMaze-based model. NextSeason maintains a small SQLite mapping database for this purpose. A bundled snapshot provides the initial mapping, and the app can refresh that mapping opportunistically from TVMaze without blocking launch or search.

This keeps search separate from the application's canonical show data while allowing TheTVDB search results to flow into the TVMaze-based detail and Watchlist features.

## Privacy

NextSeason does not require a user account, and Watchlist data is stored locally on the device.

The app uses Aptabase for a deliberately small whitelist of anonymous product analytics. Remote analytics are limited to structural information such as search query length, result counts, timing, search outcome, and whether a selected search result is already on the Watchlist. Search text and show titles are not sent as analytics parameters.

Most of the app's analytics catalog remains local and is used for diagnostics rather than remote tracking.

More information is available in the [NextSeason Privacy Policy](https://getnextseason.com/privacy.html).

## AI-Assisted Development

I built NextSeason with AI assistance for research, implementation, debugging, and review. I defined the product behavior, evaluated designs and code, tested the app, and made release decisions.

Read [Building NextSeason TV with AI](Documentation/AI-Assisted%20Development%20Retrospective.md) for the development approach, lessons learned, and changes planned for V2.

## Testing

NextSeason includes unit tests written with Swift Testing and UI tests written with XCUITest, covering areas such as:

- Search behavior and TheTVDB integration
- Show detail behavior
- Watchlist persistence and tracking
- Watchlist search
- Background refresh scheduling and refresh logic
- Local notifications
- SwiftData schema behavior
- Persistence failure and recovery
- StoreKit purchase and entitlement logic
- Free-tier Watchlist limits
- CSV export
- Analytics behavior
- Accessibility-focused UI behavior and audits
- App navigation and launch behavior

The repository also contains scripts used for profiling, diagnostics, release checks, and build safeguards.

## Developer Documentation

- [App architecture and component map](NextSeason/Documentation.docc/Documentation.md)
- [Build, diagnostics, and test scripts](Scripts/README.md)
- [Beta regression coverage](Documentation/Post-MVP/NextSeason-Beta-Regression-Test.md)
- [StoreKit manual verification](Documentation/Post-MVP/NextSeason-StoreKit-Manual-Test-Script.md)
- [Repository instructions](AGENTS.md)
- [Issues and ongoing work](https://github.com/Trial-by-Fyre/NextSeason/issues)

## About

NextSeason is created by **Trial by Fyre, LLC**, an independent developer of apps for Apple platforms.

[NextSeason](https://getnextseason.com) · [Trial by Fyre](https://trialbyfyre.com)
