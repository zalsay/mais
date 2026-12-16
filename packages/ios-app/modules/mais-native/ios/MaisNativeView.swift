import ExpoModulesCore
import SwiftUI
import UIKit

final class MaisNativeView: ExpoView {
  private let hosting = UIHostingController(rootView: RootView())

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    guard window != nil else {
      if hosting.parent != nil {
        hosting.willMove(toParent: nil)
        hosting.view.removeFromSuperview()
        hosting.removeFromParent()
      }
      return
    }
    guard hosting.parent == nil else { return }
    var responder: UIResponder? = next
    while let current = responder, !(current is UIViewController) {
      responder = current.next
    }
    guard let parent = responder as? UIViewController else { return }
    parent.addChild(hosting)
    hosting.view.frame = bounds
    hosting.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    addSubview(hosting.view)
    hosting.didMove(toParent: parent)
  }
}
