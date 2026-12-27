#import "DougLevelBars.h"
#import <objc/runtime.h>

static BOOL gLevel = NO;

#if defined(__IPHONE_27_1) && __IPHONE_OS_VERSION_MAX_ALLOWED >= __IPHONE_27_1
API_AVAILABLE(ios(27.1))
static void askAgain(UIViewController *_Nullable controller) {
  if (controller == nil) return;
  [controller setNeedsUpdateOfVerticalBarConfiguration];
  for (UIViewController *child in controller.childViewControllers) askAgain(child);
  UIViewController *presented = controller.presentedViewController;
  if (presented != nil && presented.presentingViewController == controller) askAgain(presented);
}
#endif

@implementation DougLevelBars

/// A window follows the controller on top, which may be any of the navigation's or a sheet's, so the one answer is
/// given for all of them.
+ (void)load {
#if defined(__IPHONE_27_1) && __IPHONE_OS_VERSION_MAX_ALLOWED >= __IPHONE_27_1
  if (@available(iOS 27.1, *)) {
    Method behavior = class_getInstanceMethod(UIViewController.class, @selector(preferredVerticalBarBehavior));
    if (behavior == NULL) return;
    method_setImplementation(behavior, imp_implementationWithBlock(^UIVerticalBarBehavior(__unused UIViewController *_) {
                               return gLevel ? UIVerticalBarBehaviorDisabled : UIVerticalBarBehaviorAutomatic;
                             }));
  }
#endif
}

+ (void)setLevel:(BOOL)level {
  if (gLevel == level) return;
  gLevel = level;
#if defined(__IPHONE_27_1) && __IPHONE_OS_VERSION_MAX_ALLOWED >= __IPHONE_27_1
  if (@available(iOS 27.1, *)) {
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
      if (scene.activationState == UISceneActivationStateUnattached) continue;
      if (![scene isKindOfClass:UIWindowScene.class]) continue;
      for (UIWindow *window in ((UIWindowScene *)scene).windows) {
        if (window.hidden) continue;
        askAgain(window.rootViewController);
      }
    }
  }
#endif
}

@end
