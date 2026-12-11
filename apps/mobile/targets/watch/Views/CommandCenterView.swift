import SwiftUI

/// The Command Center (docs/adr/doug-0170-apple-watch.md §4) as a sheet, where the home's Operations page can't be
/// reached: over a call, its approvals chip opens the same Operations list, with nothing of it drawn twice.
struct CommandCenterView: View {
  var body: some View {
    OperationsView()
  }
}
