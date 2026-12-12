import SwiftUI

@main
struct AppAttestPOCApp: App {
    @State private var harness = AttestationHarness()

    var body: some Scene {
        WindowGroup {
            HarnessView(harness: harness)
        }
    }
}
