package app.dougbot.androidstage

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * The stage's view on Android (src/ui/Stage.tsx, src/ui/android/NativeStageView.ts): the base color and the two
 * ambient lights of `stageLook` (src/ui/glass-look.ts), each a color, a peak alpha and its radii as shares of the
 * screen's width and height.
 */
class AndroidStageModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("AndroidStage")

    View(AndroidStageView::class) {
      Prop("baseColor") { view: AndroidStageView, value: String -> view.setBaseColor(value) }
      Prop("topLeftColor") { view: AndroidStageView, value: String -> view.setTopLeftColor(value) }
      Prop("topLeftAlpha") { view: AndroidStageView, value: Double -> view.setTopLeftAlpha(value) }
      Prop("topLeftRx") { view: AndroidStageView, value: Double -> view.setTopLeftRx(value) }
      Prop("topLeftRy") { view: AndroidStageView, value: Double -> view.setTopLeftRy(value) }
      Prop("bottomRightColor") { view: AndroidStageView, value: String -> view.setBottomRightColor(value) }
      Prop("bottomRightAlpha") { view: AndroidStageView, value: Double -> view.setBottomRightAlpha(value) }
      Prop("bottomRightRx") { view: AndroidStageView, value: Double -> view.setBottomRightRx(value) }
      Prop("bottomRightRy") { view: AndroidStageView, value: Double -> view.setBottomRightRy(value) }

      OnViewDidUpdateProps { view: AndroidStageView ->
        view.flush()
      }
    }
  }
}
