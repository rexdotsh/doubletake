// doubletake markers for an iOS app: copy this file into the app target (a React Native app too, and call start()
// from its AppDelegate: JS cannot see native frames). Each call writes one line, `[doubletake] <kind> <ms since
// 1970> …`, through os_log at the default level, which the simulator's log stream shows in release builds. Same
// protocol as the React Native SDK (src/events.ts in doubletake).
import Foundation
import QuartzCore
import os

public enum Doubletake {
  private static let log = OSLog(subsystem: "doubletake", category: "marks")

  fileprivate static func write(_ line: String) {
    let now = Int64(Date().timeIntervalSince1970 * 1000)
    os_log("%{public}@", log: log, type: .default, "[doubletake] \(line.replacingOccurrences(of: "{t}", with: String(now)))")
  }

  /// Call once at launch, on the main thread. `frames` reports hitches (`frames.hitch.ratio`, `frames.dropped`,
  /// `frames.hitch.worst`) from a CADisplayLink: a line per late frame, nothing while frames are on time.
  public static func start(frames: Bool = true) {
    if frames { HitchWatch.start() }
    write("s {t} \(frames ? "u" : "-")")
  }

  /// Marks a moment, such as the first screen with content: `mark("home")` gives `mark.home`.
  public static func mark(_ name: String) { write("m {t} \(name)") }
}

/// A display link on the main run loop, a proxy for presentation: a callback whole display intervals after the vsync
/// the previous callback targeted means the main thread missed those frames' deadlines (a commit hitch). It does not
/// see render-server hitches, and it counts a stall even when nothing on screen was changing.
private final class HitchWatch: NSObject {
  private var target: CFTimeInterval = 0
  private var interval: CFTimeInterval = 0
  private var beat: CFTimeInterval = 0

  static func start() {
    // The run loop keeps the link, and the link its target.
    CADisplayLink(target: HitchWatch(), selector: #selector(tick)).add(to: .main, forMode: .common)
  }

  // Late against the previous callback's own target, in its own interval: a change of cadence (the link slows when
  // the screen idles and speeds up when it moves) is not a hitch.
  @objc private func tick(_ link: CADisplayLink) {
    defer { (target, interval) = (link.targetTimestamp, link.targetTimestamp - link.timestamp) }
    guard target > 0, interval > 0 else { return }
    let late = link.timestamp - target
    let missed = Int((late / interval).rounded())
    // Lines carry display times on the wall clock, so the host places them against a run's edges.
    let wall = { (t: CFTimeInterval) in (Date().timeIntervalSince1970 - (CACurrentMediaTime() - t)) * 1000 }
    if missed > 0 { Doubletake.write(String(format: "u %.0f %d %.1f", wall(target), missed, late * 1000)) }
    // A checkpoint 4 times a second, after any hitch line, at this callback's vsync: once the host sees one from
    // after a run, every hitch that began in the run has been written, even one still going when the run ended.
    if link.timestamp - beat >= 0.25 {
      beat = link.timestamp
      Doubletake.write(String(format: "k %.0f", wall(link.timestamp)))
    }
  }
}
