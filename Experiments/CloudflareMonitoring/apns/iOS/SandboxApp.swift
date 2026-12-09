import SwiftUI

@main
struct SandboxApp: App {
    @UIApplicationDelegateAdaptor(RegistrationDelegate.self) private var registration

    var body: some Scene {
        WindowGroup {
            RegistrationView(registration: registration)
        }
    }
}
