# xpong

Multiplayer browser pong where the field has one side per player.

| Players | Field |
| --- | --- |
| 1 | practice against the walls |
| 2 | classic horizontal pong |
| 3 | triangle |
| 4 | square |
| … | … |
| 12 | dodecagon |

The field reshapes whenever someone joins or leaves. A 13th visitor spectates and takes the next free slot.

## Run

```sh
npm install
npm start          # PORT=8080 npm start for another port
```

Open `http://<host>:3000` in a browser. Every path is its own room, so `http://<host>:3000/friday` is a separate game from `/`.

## Play

- Mouse or touch: the paddle follows the pointer along your side.
- Keyboard: arrow keys or WASD.
- Your own side is always at the bottom (on the left in 2-player mode).
- Scoring: with 2 players a miss gives the opponent a point. With 3 or more, the last player to hit the ball scores when someone else misses it.
- Balls: one for 1-2 players, then one per two players (6 balls with 12). Bigger fields also get faster balls.

## Power-ups

Power-ups appear on the field (more often with more players) and go to whoever last hit the ball that touches them.

| Icon | Effect |
| --- | --- |
| three dots (white) | the ball splits into three; the extra balls disappear when they go out |
| bar with arrows (green) | your paddle is 60% longer for 12 seconds |
| bricks (orange) | your whole side is a solid wall for 8 seconds |
# xpongx
