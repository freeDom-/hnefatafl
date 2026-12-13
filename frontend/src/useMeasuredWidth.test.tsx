import { StrictMode } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import RatingChart from './RatingChart';
import TrainingMetricChart, { policySeries } from './TrainingMetricChart';
import { useMeasuredWidth } from './useMeasuredWidth';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function trackObservers() {
  const observers: Observer[] = [];
  class Observer {
    disconnect = vi.fn();
    target!: Element;
    constructor(private callback: ResizeObserverCallback) {}
    observe(node: Element) {
      this.target = node;
      observers.push(this);
    }
    resize(width: number) {
      act(() =>
        this.callback(
          [{ target: this.target, contentRect: { width } } as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        ),
      );
    }
  }
  vi.stubGlobal('ResizeObserver', Observer);
  return observers;
}

const entries = [{ rating_after: 1500, recorded_at: null, corrected: false }];

it('keeps both chart defaults without ResizeObserver', () => {
  vi.stubGlobal('ResizeObserver', undefined);
  const { container } = render(
    <>
      <TrainingMetricChart title="Loss" rows={[]} series={policySeries} />
      <RatingChart entries={entries} label="Rating" />
    </>,
  );
  expect(container.querySelector('.training-chart svg')?.getAttribute('viewBox')).toMatch(
    /^0 0 520 /,
  );
  expect(container.querySelector('.rating-chart')).toHaveAttribute('viewBox', '0 0 640 168');
});

function Probe({ id }: { id?: string }) {
  const [ref, width] = useMeasuredWidth<HTMLDivElement>(520);
  return (
    <>
      {id && <div key={id} ref={ref} id={id} />}
      {width}
    </>
  );
}

it('follows replaced nodes and ignores queued callbacks after cleanup in Strict Mode', () => {
  const observers = trackObservers();
  const probe = (id?: string) => (
    <StrictMode>
      <Probe id={id} />
    </StrictMode>
  );
  const { container, rerender, unmount } = render(probe('first'));
  expect(container).toHaveTextContent('520');
  const first = observers.at(-1)!;
  expect(first.target).toBe(container.querySelector('#first'));
  const count = observers.length;
  first.resize(431.5);
  expect(container).toHaveTextContent('432');
  first.resize(269.1);
  expect(container).toHaveTextContent('270');
  rerender(probe('first'));
  expect(observers).toHaveLength(count);
  rerender(probe('second'));
  expect(first.disconnect).toHaveBeenCalledOnce();
  const second = observers.at(-1)!;
  expect(second.target).toBe(container.querySelector('#second'));
  second.resize(388.4);
  first.resize(700);
  expect(container).toHaveTextContent('388');
  rerender(probe());
  expect(second.disconnect).toHaveBeenCalledOnce();
  second.resize(800);
  expect(container).toHaveTextContent('388');
  rerender(probe('third'));
  expect(observers.at(-1)!.target).toBe(container.querySelector('#third'));
  unmount();
  for (const observer of observers) expect(observer.disconnect).toHaveBeenCalledOnce();
});

it('measures a rating chart whenever data arrives after an empty render', () => {
  const observers = trackObservers();
  const chart = (empty: boolean) => <RatingChart entries={empty ? [] : entries} label="Rating" />;
  const { container, rerender } = render(chart(true));
  expect(observers).toHaveLength(0);
  rerender(chart(false));
  expect(observers[0].target).toBe(container.querySelector('svg'));
  observers[0].resize(360);
  expect(container.querySelector('svg')).toHaveAttribute('viewBox', '0 0 360 168');
  rerender(chart(true));
  expect(container).toBeEmptyDOMElement();
  expect(observers[0].disconnect).toHaveBeenCalledOnce();
  rerender(chart(false));
  observers[1].resize(410);
  observers[0].resize(800);
  expect(container.querySelector('svg')).toHaveAttribute('viewBox', '0 0 410 168');
});
