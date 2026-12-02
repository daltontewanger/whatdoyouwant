import 'dart:async';
import 'dart:math' as math;
import 'package:firebase_core/firebase_core.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_card_swiper/flutter_card_swiper.dart';
import '../models/restaurant.dart';
import '../models/saved_place.dart';
import '../models/user.dart';
import '../services/result_nudges.dart';
import '../services/room_backend.dart';
import '../services/accessibility.dart';
import '../services/my_places.dart';
import '../services/search_defaults.dart';
import 'bubble_icons.dart';
import 'what_to_expect.dart';
import 'food_chips.dart';
import 'place_card.dart';
import 'place_marks.dart';
import 'results_screen.dart';
import '../themes/main_theme.dart';

const Color cardSwipeBackground = Color(0xFFE7F8F3);

/// What to tell someone whose vote was not saved. Ballots are written straight
/// to Firestore, so a rejection usually means voting closed for this room.
String voteErrorMessage(Object error) {
  if (error is FirebaseException) {
    switch (error.code) {
      case 'permission-denied':
        return 'That vote was not counted. Voting may have ended for this room.';
      case 'unauthenticated':
        return 'This device could not be verified. Restart the app and try again.';
    }
  }
  return 'Your vote could not be saved. Check your connection.';
}

class SwipeScreen extends StatefulWidget {
  final String roomCode;
  final AppUser currentUser;
  final double radius;
  final int maxOptions;
  final List<Restaurant> restaurants;

  const SwipeScreen({
    super.key,
    required this.roomCode,
    required this.currentUser,
    required this.radius,
    required this.maxOptions,
    required this.restaurants,
  });

  @override
  SwipeScreenState createState() => SwipeScreenState();
}

class SwipeScreenState extends State<SwipeScreen> {
  late final List<Restaurant> swipeOptions;
  final CardSwiperController _cardSwiperController = CardSwiperController();

  static const int swipeTimeoutSeconds = swipeSeconds;

  final List<bool> _localVotes = [];
  int _currentIndex = 0;

  bool _navigated = false;
  bool _isLeaving = false;

  StreamSubscription<RoomState>? _roomSub;
  ResultNudges? _nudges;
  late RoomBackend _backend;
  MyPlacesStore? _places;

  @override
  void initState() {
    super.initState();
    swipeOptions = widget.restaurants;
  }

  /// Places to vote on; notice cards in between do not count.
  late final int _placeCount = swipeOptions.where((r) => r.votable).length;

  /// How many places come before card [index].
  int _placesBefore(int index) =>
      swipeOptions.take(index).where((r) => r.votable).length;

  bool get _onNotice =>
      _currentIndex < swipeOptions.length &&
      !swipeOptions[_currentIndex].votable;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_roomSub != null) return;
    _backend = RoomBackendScope.of(context).backend;
    _roomSub = _backend
        .watch(widget.roomCode)
        .listen(_onRoomUpdate, onError: (_) {});

    _nudges = ResultNudges(() => _backend.nudge(widget.roomCode));
    _places =
        RoomBackendScope.of(context).myPlaces?..addListener(_placesChanged);
    // Favorites in this deck get their details refreshed.
    _places?.seen(swipeOptions.where((r) => r.votable)).catchError((_) {});
  }

  void _placesChanged() {
    if (mounted) setState(() {});
  }

  /// Never counts as No and Favorite as Yes; both also save the place.
  /// Only the card on top can be marked.
  void _mark(int index, {required bool never}) {
    if (index != _currentIndex || _currentIndex >= swipeOptions.length) return;
    markPlace(context, swipeOptions[_currentIndex], never: never);
    _swipe(never ? CardSwiperDirection.left : CardSwiperDirection.right);
  }

  @override
  void dispose() {
    _places?.removeListener(_placesChanged);
    _isLeaving = true;
    _nudges?.stop();
    _roomSub?.cancel();
    _cardSwiperController.dispose();
    super.dispose();
  }

  // Room stream: move on to results once this person is done or time is up.
  void _onRoomUpdate(RoomState room) {
    if (_isLeaving || !mounted) return;

    final int restaurantsLen =
        room.restaurants.isNotEmpty
            ? room.restaurants.where((r) => r.votable).length
            : _placeCount;
    final bool iAmDone =
        restaurantsLen > 0 && room.myVoteCount >= restaurantsLen;
    // Someone has to close the room when time runs out, even if nobody has
    // reached the results screen yet; once it closes, leftover cards are moot.
    _nudges?.votingEndsAt(room.votingEndsAt);
    if ((iAmDone || room.status == 'closed') && !_navigated) {
      _goToResults();
    }
  }

  void _goToResults() {
    if (_navigated || _isLeaving || !mounted) return;
    _navigated = true;
    _isLeaving = true;
    _nudges?.stop();
    _roomSub?.cancel();

    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      Navigator.pushReplacement(
        context,
        MaterialPageRoute(
          builder:
              (_) => ResultsScreen(
                roomCode: widget.roomCode,
                restaurants: swipeOptions,
              ),
        ),
      );
    });
  }

  // Swiping and incremental write. The Yes and No buttons and the timeout
  // swipe the card for the person, so every vote takes the same path.
  void _swipe(CardSwiperDirection direction) {
    if (_isLeaving || !mounted) return;
    if (_currentIndex >= swipeOptions.length) return;
    try {
      _cardSwiperController.swipe(direction);
    } catch (_) {}
  }

  // Set while the timer swipes a card away, so that No is marked as the
  // app's rather than the person's.
  bool _timedOut = false;

  void _simulateLeftSwipe() {
    _timedOut = true;
    _swipe(CardSwiperDirection.left);
  }

  bool _handleSwipe(
    int previousIndex,
    int? newIndex,
    CardSwiperDirection direction,
  ) {
    if (_isLeaving) return false;
    if (previousIndex < 0 || previousIndex >= swipeOptions.length) return true;

    if (_localVotes.length > previousIndex) return true; // de-dupe

    final bool liked = (direction == CardSwiperDirection.right);
    final bool auto = _timedOut && !liked;
    _timedOut = false;
    final Restaurant restaurant = swipeOptions[previousIndex];

    _localVotes.add(liked);
    _currentIndex = previousIndex + 1;

    final bool finishedDeck = _currentIndex >= swipeOptions.length;

    // A notice card is only passed: no ballot, either way it goes.
    if (!restaurant.votable) {
      if (finishedDeck) _goToResults();
      if (mounted && !_isLeaving) setState(() {});
      return true;
    }

    _backend
        .vote(
          widget.roomCode,
          restaurant,
          liked: liked,
          index: _placesBefore(previousIndex),
          total: _placeCount,
          auto: auto,
        )
        .then((_) async {
          if (finishedDeck && !_navigated) {
            _goToResults();
          }
          // The server only needs asking once this person's last ballot is
          // stored; earlier ones cannot complete the room.
          if (finishedDeck) {
            // A failed nudge is not a failed vote; the next one retries.
            await _backend.nudge(widget.roomCode).catchError((_) => null);
          }
        })
        .catchError((Object e) async {
          if (!mounted || _isLeaving) return;
          // A refused vote often means the room has closed (the host
          // finished, or time ran out) and this phone has not heard yet. If
          // so, go straight to the result instead of voting on.
          final closed = await _backend
              .votingClosed(widget.roomCode)
              .catchError((_) => false);
          if (!mounted || _isLeaving) return;
          if (closed) {
            _goToResults();
            return;
          }
          ScaffoldMessenger.of(
            context,
          ).showSnackBar(SnackBar(content: Text(voteErrorMessage(e))));
        });

    if (mounted && !_isLeaving) setState(() {});
    return true;
  }

  // Every card has the same height, taller with bigger text so the name
  // and address still fit; the page scrolls if it gets too tall.
  double _cardHeight(BuildContext context) {
    final scaler = MediaQuery.textScalerOf(context);
    final growth = scaler.scale(10) / 10 - 1;
    // Up to two rows of food chips above the name, when the deck has any.
    final chips =
        swipeOptions.any((r) => r.foodLabels.isNotEmpty)
            ? 2 * scaler.scale(18) + 26
            : 0.0;
    return 380 + chips + 150 * growth.clamp(0.0, 2.0);
  }

  double _textHeight(
    String text,
    TextStyle style,
    double width,
    TextScaler scaler, {
    int? maxLines,
  }) {
    final painter = TextPainter(
      text: TextSpan(text: text, style: style),
      textScaler: scaler,
      textDirection: TextDirection.ltr,
      maxLines: maxLines,
    )..layout(maxWidth: math.max(width, 1));
    final height = painter.height;
    painter.dispose();
    return height;
  }

  // The least height a card can have with its text still fitting: the
  // tallest of the deck's cards, measured at this text size.
  double _cardNeed(BuildContext context, double width) {
    final theme = Theme.of(context);
    final scaler = MediaQuery.textScalerOf(context);
    // Inside the swiper's padding, the card's margin and its own padding.
    final inner = width - 40 - 16 - 56;
    // Room under the text for Never and Favorite, when cards can offer them.
    final marks =
        _places == null ? 28.0 : math.max(56.0, scaler.scale(16) * 1.4 + 24);
    var tallest = 0.0;
    for (final restaurant in swipeOptions) {
      if (!restaurant.votable) continue;
      final chips =
          restaurant.foodLabels.isNotEmpty ? 2 * scaler.scale(18) + 38 : 0.0;
      final name = _textHeight(
        restaurant.name,
        theme.textTheme.headlineMedium!.copyWith(
          fontWeight: FontWeight.w900,
          fontSize: 26,
        ),
        inner,
        scaler,
        maxLines: 2,
      );
      final address = _textHeight(
        restaurant.address,
        theme.textTheme.bodyLarge!,
        inner,
        scaler,
        maxLines: 2,
      );
      final last =
          restaurant.userEntered
              ? _textHeight(
                restaurant.note ?? '',
                theme.textTheme.bodyMedium!,
                inner,
                scaler,
                maxLines: 2,
              )
              : _textHeight(
                'Distance: ${distanceText(restaurant.distance, RoomBackendScope.distanceUnitOf(context))}',
                theme.textTheme.bodyMedium!,
                inner,
                scaler,
              );
      tallest = math.max(
        tallest,
        28 + marks + chips + name + 16 + address + 16 + last,
      );
    }
    // The swiper's own padding and the card's margin, and a little spare.
    return tallest + 31 + 24 + 8;
  }

  // How tall the card can be and whether the gaps around it tighten, so the
  // card, the timer and both vote buttons fit on the screen together. The
  // card keeps its usual size whenever there is room for it. With big text
  // or a short screen it first gives up its spare space, then the gaps and
  // the title shrink, and the page only scrolls if even its text can't fit.
  // The title gives up a little size too when space is tight.
  static double _titleSize(bool tight) => tight ? 28 : 34;

  ({double card, bool tight}) _fit(
    BuildContext context,
    Size screen,
    bool untimed,
  ) {
    final theme = Theme.of(context);
    final scaler = MediaQuery.textScalerOf(context);
    final width = math.min(screen.width, 420.0) - 40;
    double title(bool tight) => _textHeight(
      'Decide what you want',
      theme.textTheme.headlineMedium!.copyWith(
        fontWeight: FontWeight.w900,
        fontSize: _titleSize(tight),
      ),
      width,
      scaler,
    );
    final helpLabel = _textHeight(
      'What am I supposed to do?',
      theme.textTheme.labelLarge!.merge(
        theme.textButtonTheme.style?.textStyle?.resolve({}),
      ),
      width - 24 - 24 - 42,
      scaler,
    );
    final help = math.max(40.0, helpLabel + 12);
    final count = _textHeight(
      'Option 10 of 10',
      theme.textTheme.bodyMedium!.copyWith(fontWeight: FontWeight.w600),
      width,
      scaler,
    );
    final timer =
        untimed
            ? _textHeight(
              'No timer',
              theme.textTheme.titleMedium!,
              width,
              scaler,
            )
            : _textHeight(
                  '15',
                  theme.textTheme.headlineMedium!.copyWith(fontSize: 38),
                  width,
                  scaler,
                ) +
                16;
    final votes = math.max(64.0, timer);
    final credit = switch (_credit(context)) {
      final text? =>
        4 + _textHeight(text, PlaceCredit.styleOf(context), width, scaler),
      null => 0.0,
    };
    double rest(bool tight) {
      final gaps = tight ? 14 * 2 + 10 + 10 : 30 * 2 + 28 + 20;
      return gaps +
          title(tight) +
          4 +
          help +
          count +
          2 +
          votes +
          8 +
          credit +
          8 +
          4;
    }

    final need = _cardNeed(context, width);
    final preferred = math.max(need, _cardHeight(context));
    final roomAsUsual = screen.height - rest(false);
    if (roomAsUsual >= preferred) return (card: preferred, tight: false);
    if (roomAsUsual >= need) return (card: roomAsUsual, tight: false);
    final room = screen.height - rest(true);
    return (card: math.max(need, math.min(preferred, room)), tight: true);
  }

  // HERE's notice, once under the timer rather than on every card. Decks of
  // typed spots and the demo's made-up places have nothing from HERE.
  String? _credit(BuildContext context) =>
      PlaceCredit.shortFor(context) != null &&
              swipeOptions.any((r) => r.votable && !r.userEntered)
          ? PlaceCredit.textFor(context)
          : null;

  List<Widget> get _cardWidgets {
    return swipeOptions.indexed.map((entry) {
      final (index, restaurant) = entry;
      if (!restaurant.votable) return _NoticeCard(notice: restaurant);
      final favorite = _places?.isFavorite(restaurant.id) ?? false;
      final never = _places?.isNever(restaurant.id) ?? false;
      // Typed spots from the host's own list are already the host's, and a
      // place already on a list shows that instead. Only the card on top
      // offers them; the one beneath peeks out below it.
      final offersLists =
          _places != null &&
          SavedPlace.canSave(restaurant) &&
          !favorite &&
          !never;
      final canMark = offersLists && index == _currentIndex;
      return Card(
        color: cardSwipeBackground,
        shape: Theme.of(context).cardTheme.shape,
        elevation: Theme.of(context).cardTheme.elevation ?? 6,
        margin: const EdgeInsets.symmetric(vertical: 12, horizontal: 8),
        child: Stack(
          // Expanded so the text stays centred in the card around the badge.
          fit: StackFit.expand,
          children: [
            Padding(
              padding: EdgeInsets.fromLTRB(28, 28, 28, offersLists ? 56 : 28),
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  // What it serves, for places nobody has heard of.
                  if (restaurant.foodLabels.isNotEmpty) ...[
                    FoodChips(
                      labels: restaurant.foodLabels,
                      max: 4,
                      maxRows: 2,
                    ),
                    const SizedBox(height: 12),
                  ],
                  Text(
                    restaurant.name,
                    textAlign: TextAlign.center,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: Theme.of(context).textTheme.headlineMedium!.copyWith(
                      fontWeight: FontWeight.w900,
                      fontSize: 26,
                      color: Theme.of(context).colorScheme.primary,
                    ),
                  ),
                  const SizedBox(height: 16),
                  Text(
                    restaurant.address,
                    textAlign: TextAlign.center,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: Theme.of(context).textTheme.bodyLarge,
                  ),
                  const SizedBox(height: 16),
                  // Spots from the host's own list were never looked up, so they
                  // have the host's note in place of a distance.
                  if (restaurant.userEntered)
                    Text(
                      restaurant.note ?? '',
                      textAlign: TextAlign.center,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: Theme.of(context).textTheme.bodyMedium!.copyWith(
                        fontStyle: FontStyle.italic,
                      ),
                    )
                  else
                    Text(
                      'Distance: ${distanceText(restaurant.distance, RoomBackendScope.distanceUnitOf(context))}',
                      style: Theme.of(
                        context,
                      ).textTheme.bodyMedium!.copyWith(color: inkSoft),
                    ),
                ],
              ),
            ),
            if (favorite || never)
              Positioned(top: 8, right: 8, child: ListBadge(never: never)),
            if (canMark) ...[
              Positioned(
                left: 10,
                bottom: 10,
                child: _CardAction(
                  label: 'Never',
                  tooltip: 'Never what I want: vote no and save it',
                  icon: const NeverIcon(),
                  color: neverColor,
                  onTap: () => _mark(index, never: true),
                ),
              ),
              Positioned(
                right: 10,
                bottom: 10,
                child: _CardAction(
                  label: 'Favorite',
                  tooltip: 'I know what I want: vote yes and save it',
                  icon: const FavoriteIcon(),
                  iconAfter: true,
                  color: favoriteColor,
                  onTap: () => _mark(index, never: false),
                ),
              ),
            ],
          ],
        ),
      );
    }).toList();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);

    if (swipeOptions.isEmpty) {
      return Scaffold(
        backgroundColor: screenBackground,
        body: const Center(
          child: Text('No restaurants available within the selected radius.'),
        ),
      );
    }

    final bool finishedDeck = _currentIndex >= swipeOptions.length;
    // No countdown for anyone who votes without a timer.
    final bool untimed = votesWithoutTimer(context);

    return _withArrowKeys(
      Scaffold(
        backgroundColor: screenBackground,
        body: SafeArea(
          child: LayoutBuilder(
            builder: (context, constraints) {
              const maxCardWidth = 420.0;
              final fit = _fit(context, constraints.biggest, untimed);
              return Center(
                child: ConstrainedBox(
                  constraints: BoxConstraints(
                    maxWidth: maxCardWidth,
                    minHeight: constraints.maxHeight,
                  ),
                  child: Container(
                    padding: EdgeInsets.symmetric(
                      vertical: fit.tight ? 14 : 30,
                      horizontal: 20,
                    ),
                    decoration: BoxDecoration(
                      color: theme.cardColor,
                      borderRadius: BorderRadius.circular(28),
                      boxShadow: [
                        BoxShadow(
                          color: theme.colorScheme.primary.withValues(
                            alpha: 0.10,
                          ),
                          blurRadius: 18,
                          offset: const Offset(0, 8),
                        ),
                      ],
                    ),
                    child: LayoutBuilder(
                      builder: (context, innerConstraints) {
                        return SingleChildScrollView(
                          child: ConstrainedBox(
                            constraints: BoxConstraints(
                              minHeight: innerConstraints.maxHeight,
                            ),
                            child: IntrinsicHeight(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.center,
                                children: [
                                  Text(
                                    'Decide what you want',
                                    textAlign: TextAlign.center,
                                    style: theme.textTheme.headlineMedium!
                                        .copyWith(
                                          fontWeight: FontWeight.w900,
                                          fontSize: _titleSize(fit.tight),
                                          shadows: const [
                                            Shadow(
                                              color: Colors.black12,
                                              blurRadius: 4,
                                              offset: Offset(1, 2),
                                            ),
                                          ],
                                        ),
                                  ),

                                  // Folded by default so the cards and the
                                  // timer show first; it opens above the
                                  // card and pushes it down.
                                  const Padding(
                                    padding: EdgeInsets.only(top: 4),
                                    child: SwipeHelp(),
                                  ),

                                  Expanded(
                                    flex: 3,
                                    child: Column(
                                      mainAxisAlignment:
                                          MainAxisAlignment.center,
                                      children: [
                                        // Sits with the card it counts, not
                                        // with the help above.
                                        SizedBox(height: fit.tight ? 10 : 28),
                                        Text(
                                          'Option ${(_placesBefore(_currentIndex) + 1).clamp(1, _placeCount)} of $_placeCount',
                                          style: theme.textTheme.bodyMedium!
                                              .copyWith(
                                                color: inkSoft,
                                                fontWeight: FontWeight.w600,
                                              ),
                                        ),
                                        const SizedBox(height: 2),
                                        // The swiper sizes cards from these constraints; with
                                        // a loose width every card shrinks to its own text
                                        // and sits at the left edge.
                                        SizedBox(
                                          width: double.infinity,
                                          height: fit.card,
                                          child: CardSwiper(
                                            controller: _cardSwiperController,
                                            cardsCount: _cardWidgets.length,
                                            // The swiper shows two stacked cards by
                                            // default and rejects a one-card deck.
                                            numberOfCardsDisplayed:
                                                _cardWidgets.length < 2 ? 1 : 2,
                                            cardBuilder: (
                                              context,
                                              index,
                                              h,
                                              v,
                                            ) {
                                              if (index >=
                                                  _cardWidgets.length) {
                                                return null;
                                              }
                                              return _cardWidgets[index];
                                            },
                                            // Less room above the card than the
                                            // default, so "Option 3 of 10" reads
                                            // as part of it.
                                            padding: const EdgeInsets.fromLTRB(
                                              20,
                                              6,
                                              20,
                                              25,
                                            ),
                                            isLoop: false,
                                            onSwipe: _handleSwipe,
                                            onEnd: () async {
                                              // Finished locally — navigate now (waiting screen if others not done)
                                              if (!_navigated) _goToResults();
                                              // Also nudge watchdog
                                              await _backend
                                                  .nudge(widget.roomCode)
                                                  .catchError((_) => null);
                                            },
                                          ),
                                        ),
                                      ],
                                    ),
                                  ),

                                  if (!finishedDeck && _onNotice)
                                    Padding(
                                      padding: EdgeInsets.only(
                                        top: fit.tight ? 10 : 20,
                                        bottom: 8,
                                      ),
                                      child: ElevatedButton(
                                        onPressed:
                                            () => _swipe(
                                              CardSwiperDirection.left,
                                            ),
                                        child: const Text('Continue'),
                                      ),
                                    )
                                  else if (!finishedDeck)
                                    Padding(
                                      padding: EdgeInsets.only(
                                        top: fit.tight ? 10 : 20,
                                        bottom: 8,
                                      ),
                                      // Small thumbs either side of the countdown are
                                      // a tap alternative to swiping, for anyone who
                                      // cannot or would rather not drag a card.
                                      child: Row(
                                        children: [
                                          if (!_isLeaving)
                                            _VoteButton(
                                              glyph: BubbleGlyph.no,
                                              label: 'No',
                                              onTap:
                                                  () => _swipe(
                                                    CardSwiperDirection.left,
                                                  ),
                                            ),
                                          Expanded(
                                            child:
                                                untimed
                                                    ? Text(
                                                      'No timer',
                                                      textAlign:
                                                          TextAlign.center,
                                                      style: theme
                                                          .textTheme
                                                          .titleMedium!
                                                          .copyWith(
                                                            color: inkSoft,
                                                          ),
                                                    )
                                                    : TweenAnimationBuilder<
                                                      double
                                                    >(
                                                      key: ValueKey(
                                                        _currentIndex,
                                                      ),
                                                      duration: const Duration(
                                                        seconds:
                                                            swipeTimeoutSeconds,
                                                      ),
                                                      tween: Tween(
                                                        begin: 1.0,
                                                        end: 0.0,
                                                      ),
                                                      builder: (
                                                        context,
                                                        value,
                                                        child,
                                                      ) {
                                                        if (_isLeaving) {
                                                          return const SizedBox.shrink();
                                                        }
                                                        final secondsLeft =
                                                            (swipeTimeoutSeconds *
                                                                    value)
                                                                .ceil();
                                                        return Column(
                                                          children: [
                                                            Text(
                                                              secondsLeft > 0
                                                                  ? '$secondsLeft'
                                                                  : '',
                                                              style: theme
                                                                  .textTheme
                                                                  .headlineMedium!
                                                                  .copyWith(
                                                                    color:
                                                                        Colors
                                                                            .orange,
                                                                    fontSize:
                                                                        38,
                                                                  ),
                                                            ),
                                                            const SizedBox(
                                                              height: 8,
                                                            ),
                                                            LinearProgressIndicator(
                                                              value: value,
                                                              color:
                                                                  Colors.orange,
                                                              backgroundColor: theme
                                                                  .colorScheme
                                                                  .primary
                                                                  .withValues(
                                                                    alpha: 0.13,
                                                                  ),
                                                              minHeight: 8,
                                                              borderRadius:
                                                                  BorderRadius.circular(
                                                                    7,
                                                                  ),
                                                            ),
                                                          ],
                                                        );
                                                      },
                                                      onEnd: () {
                                                        if (_isLeaving ||
                                                            finishedDeck) {
                                                          return;
                                                        }
                                                        WidgetsBinding.instance
                                                            .addPostFrameCallback((
                                                              _,
                                                            ) {
                                                              if (mounted &&
                                                                  !_isLeaving &&
                                                                  !finishedDeck) {
                                                                _simulateLeftSwipe();
                                                              }
                                                            });
                                                      },
                                                    ),
                                          ),
                                          if (!_isLeaving)
                                            _VoteButton(
                                              glyph: BubbleGlyph.yes,
                                              label: 'Yes',
                                              onTap:
                                                  () => _swipe(
                                                    CardSwiperDirection.right,
                                                  ),
                                            ),
                                        ],
                                      ),
                                    ),

                                  if (_credit(context) case final credit?)
                                    Padding(
                                      padding: const EdgeInsets.only(top: 4),
                                      child: Text(
                                        credit,
                                        textAlign: TextAlign.center,
                                        style: PlaceCredit.styleOf(context),
                                      ),
                                    ),
                                  const SizedBox(height: 8),
                                ],
                              ),
                            ),
                          ),
                        );
                      },
                    ),
                  ),
                ),
              );
            },
          ),
        ),
      ),
    );
  }

  // Arrow keys vote too, for anyone using a keyboard.
  Widget _withArrowKeys(Widget child) => CallbackShortcuts(
    bindings: {
      const SingleActivator(LogicalKeyboardKey.arrowLeft):
          () => _swipe(CardSwiperDirection.left),
      const SingleActivator(LogicalKeyboardKey.arrowRight):
          () => _swipe(CardSwiperDirection.right),
    },
    child: Focus(autofocus: true, child: child),
  );
}

/// The "meh" or "yum" bubble either side of the countdown. Its tail points
/// at the timer. Its name is in the tooltip and what screen readers announce.
class _VoteButton extends StatelessWidget {
  const _VoteButton({
    required this.glyph,
    required this.label,
    required this.onTap,
  });

  final BubbleGlyph glyph;
  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) => Semantics(
    button: true,
    label: 'Vote $label',
    excludeSemantics: true,
    child: Tooltip(
      message: 'Vote $label',
      child: InkResponse(
        onTap: onTap,
        radius: 32,
        child: Padding(
          padding: const EdgeInsets.all(4),
          child: BubbleIcon(
            glyph,
            size: 56,
            tailRight: glyph == BubbleGlyph.no,
          ),
        ),
      ),
    ),
  );
}

/// Never or Favorite on the card: a vote that also saves the place to a
/// list. Buttons only, so a list is never changed by a stray swipe.
class _CardAction extends StatelessWidget {
  const _CardAction({
    required this.label,
    required this.tooltip,
    required this.icon,
    required this.color,
    required this.onTap,
    this.iconAfter = false,
  });

  final String label;
  final String tooltip;
  final Widget icon;
  final Color color;
  final VoidCallback onTap;
  final bool iconAfter;

  @override
  Widget build(BuildContext context) {
    final text = Text(
      label,
      style: TextStyle(color: color, fontWeight: FontWeight.w700, fontSize: 14),
    );
    return Semantics(
      button: true,
      label: tooltip,
      excludeSemantics: true,
      child: Tooltip(
        message: tooltip,
        child: InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(20),
          child: Padding(
            padding: const EdgeInsets.all(8),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                if (!iconAfter) ...[icon, const SizedBox(width: 8)],
                text,
                if (iconAfter) ...[const SizedBox(width: 8), icon],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// A card between places that nobody votes on, passed with Continue or a
/// swipe either way.
class _NoticeCard extends StatelessWidget {
  const _NoticeCard({required this.notice});

  final Restaurant notice;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Card(
      color: Colors.white,
      shape: theme.cardTheme.shape,
      elevation: theme.cardTheme.elevation ?? 6,
      margin: const EdgeInsets.symmetric(vertical: 12, horizontal: 8),
      child: Padding(
        padding: const EdgeInsets.all(28),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Text(
              'Not a place to vote on',
              style: theme.textTheme.bodySmall!.copyWith(color: inkSoft),
            ),
            const SizedBox(height: 12),
            Text(
              notice.name,
              textAlign: TextAlign.center,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.headlineSmall!.copyWith(
                fontWeight: FontWeight.w800,
                color: theme.colorScheme.primary,
              ),
            ),
            const SizedBox(height: 12),
            Text(
              notice.address,
              textAlign: TextAlign.center,
              maxLines: 5,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.bodyLarge,
            ),
          ],
        ),
      ),
    );
  }
}
