import SwiftUI

struct RegistrationView: View {
    @ObservedObject var registration: RegistrationDelegate

    var body: some View {
        NavigationStack {
            Form {
                Section("Device registration") {
                    Text(registration.status)
                    Button("Register This iPhone", action: registration.register)
                        .disabled(registration.isRegistering)
                }

                Section("Test alert") {
                    Text(
                        registration.lastAlert ?? "No test alert received while this app was open.")
                }
            }
            .navigationTitle("NextSeason APNs Test")
        }
    }
}
