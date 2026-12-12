import SwiftUI

struct HarnessView: View {
    @Bindable var harness: AttestationHarness

    var body: some View {
        NavigationStack {
            Form {
                Section("Server") {
                    TextField("Server address", text: $harness.serverAddress)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    LabeledContent(
                        "App Attest supported", value: harness.isSupported ? "Yes" : "No")
                    LabeledContent("Key stored", value: harness.hasKey ? "Yes" : "No")
                    LabeledContent("Credential stored", value: harness.hasCredential ? "Yes" : "No")
                }

                Section("Steps") {
                    Button("Register This Installation", action: harness.register)
                    Button("Check Credential", action: harness.checkCredential)
                    Button("Send Assertion") { harness.sendAssertion(replayAfterwards: false) }
                }

                Section("Failure checks") {
                    Button("Send Assertion, Then Replay It") {
                        harness.sendAssertion(replayAfterwards: true)
                    }
                    Button("Re-attest Registered Key", action: harness.reattestRegisteredKey)
                    Button(
                        "Forget Local State", role: .destructive, action: harness.forgetLocalState)
                }
                .disabled(harness.isBusy)

                Section("Log") {
                    if harness.log.isEmpty {
                        Text("No activity yet.").foregroundStyle(.secondary)
                    }
                    ForEach(Array(harness.log.enumerated()), id: \.offset) { _, entry in
                        Text(entry).font(.footnote.monospaced())
                    }
                }
            }
            .disabled(harness.isBusy)
            .navigationTitle("App Attest Test")
        }
    }
}
