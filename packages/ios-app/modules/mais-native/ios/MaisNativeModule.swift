import ExpoModulesCore

public final class MaisNativeModule: Module {
  public func definition() -> ModuleDefinition {
    Name("MaisNative")
    View(MaisNativeView.self) {}
  }
}
