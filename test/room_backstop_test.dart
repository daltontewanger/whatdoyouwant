import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:whatdoyouwant/services/room_backstop.dart';

// Short real intervals: each test waits a few ticks, never seconds.
const tick = Duration(milliseconds: 20);
Future<void> ticks(int count) => Future.delayed(tick * count + tick ~/ 2);

void main() {
  test(
    'hands over the server view as soon as it is ahead of the listener',
    () async {
      var server = 'lobby';
      String? listener = 'lobby';
      var asked = 0;
      final views = <String>[];
      final backstop = RoomBackstop(
        ask: () async {
          asked++;
          return {'status': server};
        },
        shown: () => listener,
        onAhead: (view) => views.add(view['status'] as String),
        reconnect: () async {},
        every: tick,
      )..start();

      await ticks(2);
      expect(asked, greaterThanOrEqualTo(2));
      expect(views, isEmpty, reason: 'nothing to catch up on in the lobby');

      server = 'voting';
      await ticks(1);
      expect(views, contains('voting'));

      // The screen now shows voting, so the same answer is no longer ahead.
      listener = 'voting';
      final seen = views.length;
      await ticks(2);
      expect(views.length, seen);

      backstop.stop();
      final settled = asked;
      await ticks(3);
      expect(asked, settled, reason: 'no more questions once stopped');
    },
  );

  test('restarts the live connection at most once per gap', () async {
    var reconnects = 0;
    var now = DateTime(2026, 11, 11, 12);
    final backstop = RoomBackstop(
      ask: () async => {'status': 'voting'},
      // The listener never catches up in this test.
      shown: () => 'lobby',
      onAhead: (_) {},
      reconnect: () async => reconnects++,
      every: tick,
      reconnectGap: const Duration(seconds: 30),
      clock: () => now,
    )..start();

    await ticks(4);
    expect(reconnects, 1, reason: 'a slow reconnect is left to finish');

    now = now.add(const Duration(seconds: 31));
    await ticks(2);
    expect(reconnects, 2);
    backstop.stop();
  });

  test(
    'a failed question is retried; an answer after stop changes nothing',
    () async {
      var fail = true;
      var ahead = 0;
      late RoomBackstop backstop;
      backstop = RoomBackstop(
        ask: () async {
          if (fail) throw StateError('offline');
          // The listener caught up while this question was out.
          backstop.stop();
          return {'status': 'voting'};
        },
        shown: () => 'lobby',
        onAhead: (_) => ahead++,
        reconnect: () async {},
        every: tick,
      )..start();

      await ticks(1);
      expect(backstop.running, isTrue, reason: 'a failed check is retried');
      fail = false;
      await ticks(2);
      expect(ahead, 0);
      expect(backstop.running, isFalse);
    },
  );

  test('before the listener shows anything, any answer is news', () async {
    final views = <String>[];
    final backstop = RoomBackstop(
      ask: () async => {'status': 'lobby'},
      shown: () => null,
      onAhead: (view) => views.add(view['status'] as String),
      reconnect: () async {},
      every: tick,
    )..start();
    await ticks(1);
    expect(views, contains('lobby'));
    backstop.stop();
  });

  test('rooms only move forward', () {
    expect(roomStage('lobby'), lessThan(roomStage('voting')));
    expect(roomStage('voting'), lessThan(roomStage('closed')));
    expect(roomStage(null), roomStage('lobby'));
  });

  group('a failed listener', () {
    ListenerRecovery recovery({
      required Future<Map<String, dynamic>> Function() ask,
      required List<String> events,
    }) => ListenerRecovery(
      ask: ask,
      isGone: (error) => error == 'gone',
      onView: (view) => events.add('view ${view['status']}'),
      relisten: () => events.add('relisten'),
      onGone: () => events.add('gone'),
      waits: const [tick],
    );

    test(
      'is not taken as a closed room while the server still has it',
      () async {
        final events = <String>[];
        final watcher = recovery(
          ask: () async => {'status': 'lobby'},
          events: events,
        );
        await watcher.failed();
        expect(events, ['view lobby', 'relisten']);
      },
    );

    test('ends the room only when the server says it is gone', () async {
      final events = <String>[];
      final watcher = recovery(ask: () async => throw 'gone', events: events);
      await watcher.failed();
      await watcher.failed();
      expect(events, ['gone'], reason: 'said once, and nothing after');
    });

    test('keeps asking while the server cannot be reached', () async {
      final events = <String>[];
      var tries = 0;
      final watcher = recovery(
        ask: () async {
          if (++tries < 3) throw 'unavailable';
          return {'status': 'voting'};
        },
        events: events,
      );
      await watcher.failed();
      expect(tries, 3);
      expect(events, ['view voting', 'relisten']);
    });

    test('does nothing more once the room is no longer watched', () async {
      final events = <String>[];
      final asked = Completer<Map<String, dynamic>>();
      final watcher = recovery(ask: () => asked.future, events: events);
      final running = watcher.failed();
      watcher.stop();
      asked.complete({'status': 'lobby'});
      await running;
      expect(events, isEmpty);
    });
  });
}
