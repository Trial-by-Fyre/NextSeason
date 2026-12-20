//
//  NextSeasonMain.swift
//  NextSeason
//

import SwiftUI

/// Chooses the app type once, at launch. A delegate adaptor cannot be conditional
/// inside an `App`, so the push delegate belongs to a separate type that runs only
/// while `V2BackendEnabled` is on.
@main
enum NextSeasonMain {
    static func main() {
        if BackendFeatureFlag.isEnabled {
            NextSeasonBackendApp.main()
        } else {
            NextSeasonApp.main()
        }
    }
}

/// The same app plus the delegate that receives the APNs token.
private struct NextSeasonBackendApp: App {
    @UIApplicationDelegateAdaptor(PushTokenAppDelegate.self) private var pushTokenDelegate
    private var app = NextSeasonApp()

    var body: some Scene { app.body }
}

/// Lets SwiftUI manage `NextSeasonApp`'s state when it is nested in another app.
extension NextSeasonApp: DynamicProperty {}
