#import "DougFoldHinge.h"

@interface DougFoldHinge ()
@property (nonatomic, copy) void (^change)(NSString *, CGFloat, CGFloat);
@property (nonatomic, weak) UIView *view;
@property (nonatomic, strong, nullable) id<UIInteraction> interaction;
@property (nonatomic) BOOL half;
@property (nonatomic, copy, nullable) NSString *lastAxis;
@property (nonatomic) CGFloat lastStart;
@property (nonatomic) CGFloat lastEnd;
@property (nonatomic) BOOL hasEmitted;
@end

@implementation DougFoldHinge

- (instancetype)initWithChange:(void (^)(NSString *, CGFloat, CGFloat))change {
  if (self = [super init]) {
    _change = [change copy];
  }
  return self;
}

- (BOOL)active {
  return self.interaction != nil;
}

- (void)emitAxis:(NSString *)axis start:(CGFloat)start end:(CGFloat)end {
  if (self.hasEmitted && [self.lastAxis isEqualToString:axis] && self.lastStart == start && self.lastEnd == end) {
    return;
  }
  self.hasEmitted = YES;
  self.lastAxis = axis;
  self.lastStart = start;
  self.lastEnd = end;
  self.change(axis, start, end);
}

- (void)followView:(UIView *)view {
  [self stop];
  self.view = view;
#if defined(__IPHONE_27_1) && __IPHONE_OS_VERSION_MAX_ALLOWED >= __IPHONE_27_1
  if (@available(iOS 27.1, *)) {
    __weak DougFoldHinge *weakSelf = self;
    UIHingeInteraction *hinge =
        [[UIHingeInteraction alloc] initWithUpdateHandler:^(UIHingeInteraction *_, UIHingeInteractionUpdate *update) {
          weakSelf.half = update.hinge.status == UIHingeStatusPartiallyOpen;
          [weakSelf measure];
        }];
    [view addInteraction:hinge];
    self.interaction = hinge;
  }
#endif
}

- (void)measure {
  UIView *view = self.view;
  if (!self.half || view == nil) {
    [self emitAxis:@"flat" start:0 end:0];
    return;
  }
#if defined(__IPHONE_27_1) && __IPHONE_OS_VERSION_MAX_ALLOWED >= __IPHONE_27_1
  if (@available(iOS 27.1, *)) {
    for (UIViewReservedRegion *region in [view reservedRegionsOfKind:UIViewReservedRegionKind.divisionRegionKind
                                                       options:UIViewReservedRegionQueryOptionsIncludeInactive]) {
      CGRect frame = region.frame;
      // The fold runs along its region's longer side.
      if (frame.size.height > frame.size.width) {
        [self emitAxis:@"book" start:CGRectGetMinX(frame) end:CGRectGetMaxX(frame)];
      } else {
        [self emitAxis:@"table" start:CGRectGetMinY(frame) end:CGRectGetMaxY(frame)];
      }
      return;
    }
  }
#endif
  [self emitAxis:@"flat" start:0 end:0];
}

- (void)stop {
  if (self.interaction != nil) {
    [self.view removeInteraction:self.interaction];
  }
  self.interaction = nil;
  self.half = NO;
  self.hasEmitted = NO;
  self.lastAxis = nil;
  self.lastStart = 0;
  self.lastEnd = 0;
}

@end
