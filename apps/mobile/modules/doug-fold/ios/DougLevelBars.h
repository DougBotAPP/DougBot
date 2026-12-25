#import <UIKit/UIKit.h>

NS_ASSUME_NONNULL_BEGIN

/// Where an iPhone Duo has the clock, the back button and a screen's own buttons
/// (docs/adr/doug-0237-big-screens.md).
@interface DougLevelBars : NSObject

/// YES: along the top. NO: where iOS has them, which is a column down the right edge when the phone is closed.
+ (void)setLevel:(BOOL)level;

@end

NS_ASSUME_NONNULL_END
