import SwiftUI

// SLOW=1 at build time (`-D SLOW`) makes the "before" app: 300 ms of main-thread work before the first
// screen, heavier rows, and 100 ms of work in the button's tap before the screen answers it. JANK=1 (`-D JANK`)
// plants hitches instead: every tenth row takes 50 ms.
@main
struct SampleApp: App {
  init() { Doubletake.start() }
  var body: some Scene { WindowGroup { ContentView() } }
}

func busy(_ ms: Double) {
  let end = Date().addingTimeInterval(ms / 1000)
  var x = 0.0
  while Date() < end { x += (x + 1).squareRoot() }
}

struct ContentView: View {
  @State private var ready = false
  @State private var on = false
  var body: some View {
    Group {
      if ready {
        VStack(spacing: 0) {
          Button {
            Doubletake.mark("tap")
            #if SLOW
              busy(100)
            #endif
            on.toggle()
          } label: {
            (on ? Color.black : Color.gray).frame(maxWidth: .infinity).frame(height: 160)
          }
          .buttonStyle(NoHighlight())
          .accessibilityIdentifier("toggle")
          List(0..<2000, id: \.self) { i in
            Row(index: i)
          }
        }
        .onAppear { DispatchQueue.main.async { Doubletake.mark("home") } }
      } else {
        Color.white
      }
    }
    .task {
      #if SLOW
        busy(300)
      #endif
      ready = true
    }
  }
}

// No press highlight: the first change a tap makes is its action's, so the planted delay shows in it.
struct NoHighlight: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View { configuration.label }
}

struct Row: View {
  let index: Int
  var body: some View {
    #if SLOW
      let _ = busy(4)
    #endif
    #if JANK
      let _ = index.isMultiple(of: 10) ? busy(50) : ()
    #endif
    Text("Row \(index)").frame(height: 44)
  }
}
