import {
  Children,
  forwardRef,
  type ReactNode,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import {
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  ScrollView,
  type ScrollViewInstance,
  type StyleProp,
  View,
  type ViewStyle,
} from "react-native";

/** What a page change says, in the shape the screens read (`e.nativeEvent.position`). */
export interface PageSelected {
  nativeEvent: { position: number };
}

export interface PagerHandle {
  setPage(page: number): void;
  setPageWithoutAnimation(page: number): void;
}

/**
 * Pages side by side, one at a time, swiped sideways: a paging scroll view, so it needs no native module of its own
 * (the presentation's slide opened large and presenting, ADR 0196 §9). Each child fills the pager's box. A page turned
 * by the finger or by `setPage` is told once through `onPageSelected`.
 */
export const Pager = forwardRef<
  PagerHandle,
  {
    style?: StyleProp<ViewStyle>;
    initialPage?: number;
    onPageSelected?: (e: PageSelected) => void;
    children?: ReactNode;
  }
>(function Pager({ style, initialPage = 0, onPageSelected, children }, ref) {
  const scroll = useRef<ScrollViewInstance>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });
  const page = useRef(initialPage);
  const told = useRef(onPageSelected);
  told.current = onPageSelected;
  const select = useCallback((to: number) => {
    if (to === page.current) return;
    page.current = to;
    told.current?.({ nativeEvent: { position: to } });
  }, []);
  const go = useCallback(
    (to: number, animated: boolean) => {
      scroll.current?.scrollTo({ x: to * box.width, y: 0, animated });
      select(to);
    },
    [box.width, select],
  );
  useImperativeHandle(ref, () => ({ setPage: (to) => go(to, true), setPageWithoutAnimation: (to) => go(to, false) }), [
    go,
  ]);
  // A new size (the phone turned sideways to present) keeps the same page in sight.
  useEffect(() => {
    if (box.width > 0) scroll.current?.scrollTo({ x: page.current * box.width, y: 0, animated: false });
  }, [box.width]);
  const settled = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    if (box.width <= 0) return;
    select(Math.round(e.nativeEvent.contentOffset.x / box.width));
  };
  return (
    <View
      style={style}
      onLayout={(e) => {
        const { width, height } = e.nativeEvent.layout;
        if (width !== box.width || height !== box.height) setBox({ width, height });
      }}
    >
      {box.width > 0 ? (
        <ScrollView
          ref={scroll}
          horizontal
          pagingEnabled
          showsHorizontalScrollIndicator={false}
          contentOffset={{ x: page.current * box.width, y: 0 }}
          onMomentumScrollEnd={settled}
          keyboardShouldPersistTaps="handled"
        >
          {Children.map(children, (child) => (
            <View style={{ width: box.width, height: box.height }}>{child}</View>
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
});
