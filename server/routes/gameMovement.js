const {
    rollDice,
    rollDemoDice,
    calculateNewPosition
} = require('../Gameplay/movement');

const DEMO_DICE_JAIL_UNSAFE_SPACES = new Set([2, 7, 17, 22, 30, 33, 36]);

function getOpeningRollOrder(players, gameId) {
    const orderedPlayers = [...players].sort(
        (first, second) => Number(first.player_id) - Number(second.player_id)
    );
    let seed = (Number(gameId) ^ 0x9e3779b9) >>> 0;
    const nextRandom = () => {
        seed = (seed + 0x6d2b79f5) >>> 0;
        let value = seed;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };

    for (let index = orderedPlayers.length - 1; index > 0; index -= 1) {
        const swapIndex = Math.floor(nextRandom() * (index + 1));
        [orderedPlayers[index], orderedPlayers[swapIndex]] =
            [orderedPlayers[swapIndex], orderedPlayers[index]];
    }

    return orderedPlayers;
}

function rollDemoDiceWithoutJail(
    currentPosition,
    visitedPositions,
    avoidDoubles = false,
    additionalUnsafeSpaces = []
) {
    const unsafeSpaces = new Set([
        ...DEMO_DICE_JAIL_UNSAFE_SPACES,
        ...additionalUnsafeSpaces
    ]);
    const visited = new Set(
        String(visitedPositions || '')
            .split(',')
            .filter(value => value !== '')
            .map(Number)
    );
    const safeRolls = [];

    for (let die1 = 1; die1 <= 6; die1 += 1) {
        for (let die2 = 1; die2 <= 6; die2 += 1) {
            if (avoidDoubles && die1 === die2) {
                continue;
            }

            const total = die1 + die2;
            const targetPosition = (currentPosition + total) % 40;
            if (!unsafeSpaces.has(targetPosition)) {
                safeRolls.push({ die1, die2, total, targetPosition });
            }
        }
    }

    const unvisitedRolls = safeRolls.filter(
        roll => !visited.has(roll.targetPosition)
    );
    const availableRolls = unvisitedRolls.length > 0
        ? unvisitedRolls
        : safeRolls;
    const chosenRoll = availableRolls[
        Math.floor(Math.random() * availableRolls.length)
    ];

    return {
        die1: chosenRoll.die1,
        die2: chosenRoll.die2,
        total: chosenRoll.total
    };
}

const { updatePlayerMoney } = require('../Gameplay/money');
const { payRent } = require('../Gameplay/properties');
const {
    declareBankruptcy,
    recordPendingDebt,
    settlePendingDebt
} = require('../Gameplay/bankrupt');
const chanceCards = require('../Gameplay/chance');
const communityChestCards = require('../Gameplay/communityChest');

const {
    applyPlayerTransferCard
} = require('../Gameplay/chanceTransfers');

function emitPlayerBankrupt(io, gameId, bankruptcy) {
    if (!io || !bankruptcy) return;

    io.to(`game:${gameId}`).emit('playerBankrupt', {
        gameId,
        ...bankruptcy
    });
}

function sendZeroBalanceBankruptcy(
    io,
    res,
    sendJson,
    gameId,
    bankruptcy,
    responseData
) {
    emitPlayerBankrupt(io, gameId, bankruptcy);
    sendJson(res, 200, {
        ...responseData,
        message: `${bankruptcy.playerName} went bankrupt at $0.`,
        bankruptcy
    });
}

function sendPendingDebtResponse(
    db,
    res,
    sendJson,
    gameId,
    debtorPlayerId,
    creditorPlayerId,
    amountDue,
    debtSource,
    responseData = {}
) {
    recordPendingDebt(
        db,
        gameId,
        debtorPlayerId,
        creditorPlayerId,
        amountDue,
        debtSource,
        (debtErr, debtResult) => {
            sendJson(res, debtErr ? 500 : 409, {
                ...responseData,
                message: debtErr
                    ? debtErr.message
                    : 'Payment is pending. Sell buildings or mortgage properties, then retry the payment.',
                ...(debtErr
                    ? {}
                    : { pendingDebtId: debtResult.insertId })
            });
        }
    );
}

function recordPendingDebtsForPlayers(
    db,
    gameId,
    debtorPlayerId,
    amountPerPlayer,
    debtSource,
    callback
) {
    db.query(
        `SELECT player_id
         FROM Player
         WHERE game_id = ?
           AND player_id <> ?
           AND is_bankrupt = 0`,
        [gameId, debtorPlayerId],
        (playersErr, players) => {
            if (playersErr) {
                callback(playersErr);
                return;
            }

            const pendingDebtIds = [];
            let playerIndex = 0;

            const recordNextDebt = () => {
                if (playerIndex >= players.length) {
                    callback(null, pendingDebtIds);
                    return;
                }

                const creditorPlayerId = Number(
                    players[playerIndex].player_id
                );
                playerIndex += 1;

                recordPendingDebt(
                    db,
                    gameId,
                    debtorPlayerId,
                    creditorPlayerId,
                    amountPerPlayer,
                    debtSource,
                    (debtErr, debtResult) => {
                        if (debtErr) {
                            callback(debtErr);
                            return;
                        }

                        pendingDebtIds.push(debtResult.insertId);
                        recordNextDebt();
                    }
                );
            };

            recordNextDebt();
        }
    );
}

function handleGameMovementRequest(req, res, { db, getSession, sendJson, readJsonBody, io }) {
    const route = req.url.split('?')[0];

    if (req.method === 'POST' && route === '/games/pay-pending-debt') {
        const session = getSession(req);

        if (!session) {
            sendJson(res, 401, {
                message: 'Please log in before paying a pending debt.'
            });
            return true;
        }

        readJsonBody(req, res, requestData => {
            const gameId = Number(requestData.gameId);
            const pendingDebtId = Number(requestData.pendingDebtId);

            if (
                !Number.isSafeInteger(gameId) ||
                gameId <= 0 ||
                !Number.isSafeInteger(pendingDebtId) ||
                pendingDebtId <= 0
            ) {
                sendJson(res, 400, {
                    message: 'Invalid pending debt payment request.'
                });
                return;
            }

            settlePendingDebt(
                db,
                gameId,
                pendingDebtId,
                Number(session.userId),
                (paymentErr, payment) => {
                    if (paymentErr) {
                        const conflictMessages = new Set([
                            'You can only retry this debt during your turn.',
                            'The debtor is bankrupt.',
                            'You still do not have enough money to pay this debt.',
                            'The creditor is no longer active.',
                            'The payment could not be taken from your balance.',
                            'Could not clear the paid debt.'
                        ]);
                        const status =
                            paymentErr.message === 'Pending debt not found.'
                                ? 404
                                : paymentErr.message.startsWith('Invalid')
                                    ? 400
                                    : paymentErr.message.startsWith('You cannot')
                                        ? 403
                                        : conflictMessages.has(paymentErr.message)
                                            ? 409
                                            : 500;
                        sendJson(res, status, {
                            message: paymentErr.message
                        });
                        return;
                    }

                if (payment.bankruptcy) {
                    emitPlayerBankrupt(io, gameId, payment.bankruptcy);
                }

                    if (io) {
                        io.to(`game:${gameId}`).emit('pendingDebtPaid', {
                            gameId,
                            ...payment
                        });
                    }

                    sendJson(res, 200, {
                    message: payment.bankruptcy
                        ? `${payment.debtorName} went bankrupt at $0.`
                        : `Paid $${payment.amountDue} for ${payment.debtSource}.`,
                        payment
                    });
                }
            );
        });

        return true;
    }

    if (req.method === 'POST' && route === '/games/use-jail-card') {
        const session = getSession(req);

        if (!session) {
            sendJson(res, 401, {
                message: 'Please log in before using a Jail card.'
            });
            return true;
        }

        readJsonBody(req, res, requestData => {
            const gameId = Number(requestData.gameId);

            if (!Number.isSafeInteger(gameId) || gameId <= 0) {
                sendJson(res, 400, { message: 'Invalid game ID.' });
                return;
            }

            db.query(
                `SELECT game_status, current_player_id
                 FROM Game
                 WHERE game_id = ?`,
                [gameId],
                (gameErr, games) => {
                    if (gameErr) {
                        sendJson(res, 500, {
                            message: 'Could not check the game.'
                        });
                        return;
                    }

                    if (
                        games.length === 0 ||
                        games[0].game_status !== 'in_progress'
                    ) {
                        sendJson(res, 409, {
                            message: 'This game is not in progress.'
                        });
                        return;
                    }

                    db.query(
                        `SELECT player_id, is_in_jail, jail_free_cards
                         FROM Player
                         WHERE game_id = ?
                           AND user_id = ?
                           AND is_bankrupt = 0
                           AND (
                               NOT EXISTS (
                                   SELECT 1 FROM Game
                                   WHERE Game.game_id = Player.game_id
                                     AND Game.game_mode = 'local'
                               )
                               OR player_id = (
                                   SELECT current_player_id FROM Game
                                   WHERE Game.game_id = Player.game_id
                               )
                           )`,
                        [gameId, session.userId],
                        (playerErr, players) => {
                            if (playerErr || players.length === 0) {
                                sendJson(res, 403, {
                                    message: 'You are not an active player in this game.'
                                });
                                return;
                            }

                            const player = players[0];

                            if (
                                Number(games[0].current_player_id) !==
                                Number(player.player_id)
                            ) {
                                sendJson(res, 409, {
                                    message: 'It is not your turn.'
                                });
                                return;
                            }

                            db.query(
                                `UPDATE Player
                                 SET is_in_jail = 0,
                                     jail_turns = 0,
                                     jail_free_cards = jail_free_cards - 1
                                 WHERE player_id = ?
                                   AND game_id = ?
                                   AND is_in_jail = 1
                                   AND jail_free_cards > 0
                                   AND is_bankrupt = 0`,
                                [player.player_id, gameId],
                                (updateErr, result) => {
                                    if (updateErr || result.affectedRows !== 1) {
                                        sendJson(res, 409, {
                                            message: 'You cannot use a Jail card right now.'
                                        });
                                        return;
                                    }

                                    sendJson(res, 200, {
                                        message: 'Jail card used. You are free to roll.'
                                    });
                                }
                            );
                        }
                    );
                }
            );
        });

        return true;
    }

    // RECORD A PLAYER'S OPENING ROLL
    if (req.method === 'POST' && route === '/games/starting-roll') {
        const session = getSession(req);

        if (!session) {
            sendJson(res, 401, {
                message: 'Please log in before rolling to go first.'
            });
            return true;
        }

        readJsonBody(req, res, requestData => {
            const gameId = Number(requestData.gameId);

            if (!Number.isSafeInteger(gameId) || gameId <= 0) {
                sendJson(res, 400, { message: 'Invalid game ID.' });
                return;
            }

            db.getConnection((connectionErr, connection) => {
                if (connectionErr) {
                    console.error('Opening roll connection error:', connectionErr);
                    sendJson(res, 500, {
                        message: 'Could not record the opening roll.'
                    });
                    return;
                }

                connection.beginTransaction(async beginErr => {
                    if (beginErr) {
                        connection.release();
                        sendJson(res, 500, {
                            message: 'Could not begin the opening roll.'
                        });
                        return;
                    }

                    const query = (sql, values = []) =>
                        new Promise((resolve, reject) => {
                            connection.query(sql, values, (error, result) => {
                                if (error) reject(error);
                                else resolve(result);
                            });
                        });

                    const rejectRequest = (status, message) => {
                        const error = new Error(message);
                        error.httpStatus = status;
                        throw error;
                    };

                    try {
                        const games = await query(
                            `SELECT game_status, game_mode, host_user_id,
                                    current_player_id, roll_for_first_turn
                             FROM Game
                             WHERE game_id = ?
                             FOR UPDATE`,
                            [gameId]
                        );

                        if (games.length === 0) {
                            rejectRequest(404, 'Game not found.');
                        }

                        const game = games[0];

                        if (
                            game.game_status !== 'in_progress' ||
                            Number(game.roll_for_first_turn) !== 1 ||
                            game.current_player_id !== null
                        ) {
                            rejectRequest(
                                409,
                                'The opening roll is not active for this game.'
                            );
                        }

                        if (
                            game.game_mode === 'local' &&
                            Number(game.host_user_id) !== Number(session.userId)
                        ) {
                            rejectRequest(
                                403,
                                'Only the local game host can submit an opening roll.'
                            );
                        }

                        const players = await query(
                            `SELECT player_id, user_id, player_name,
                                    opening_roll, opening_roll_active, is_bankrupt
                             FROM Player
                             WHERE game_id = ?
                             ORDER BY player_id
                             FOR UPDATE`,
                            [gameId]
                        );

                        const activePlayers = getOpeningRollOrder(
                            players.filter(
                                player =>
                                    Number(player.is_bankrupt) !== 1 &&
                                    Number(player.opening_roll_active) === 1
                            ),
                            gameId
                        );
                        const nextPlayer = activePlayers.find(
                            player => player.opening_roll === null
                        );

                        if (!nextPlayer) {
                            rejectRequest(
                                409,
                                'There are no opening rolls waiting to be made.'
                            );
                        }

                        if (game.game_mode === 'local') {
                            if (
                                Number(requestData.playerId) !==
                                Number(nextPlayer.player_id)
                            ) {
                                rejectRequest(
                                    409,
                                    `It is ${nextPlayer.player_name}'s turn to roll.`
                                );
                            }
                        } else if (
                            Number(nextPlayer.user_id) !== Number(session.userId)
                        ) {
                            rejectRequest(
                                409,
                                `Waiting for ${nextPlayer.player_name} to roll.`
                            );
                        }

                        const dice = rollDice();
                        const updateResult = await query(
                            `UPDATE Player
                             SET opening_roll = ?
                             WHERE player_id = ?
                               AND game_id = ?
                               AND opening_roll IS NULL
                               AND opening_roll_active = 1
                               AND is_bankrupt = 0`,
                            [dice.total, nextPlayer.player_id, gameId]
                        );

                        if (updateResult.affectedRows !== 1) {
                            rejectRequest(
                                409,
                                'That opening roll was already recorded.'
                            );
                        }

                        nextPlayer.opening_roll = dice.total;
                        const pendingPlayers = activePlayers.filter(
                            player => player.opening_roll === null
                        );
                        const roundRolls = activePlayers
                            .filter(player => player.opening_roll !== null)
                            .map(player => ({
                                playerId: Number(player.player_id),
                                playerName: player.player_name,
                                total: Number(player.opening_roll)
                            }));

                        let message;
                        let nextPlayerId = null;
                        let winnerPlayerId = null;
                        let tiedPlayerIds = [];

                        if (pendingPlayers.length > 0) {
                            nextPlayerId = Number(pendingPlayers[0].player_id);
                            message =
                                `${nextPlayer.player_name} rolled a ${dice.die1} and a ` +
                                `${dice.die2} (${dice.total}). ` +
                                `Next roller: ${pendingPlayers[0].player_name}.`;
                        } else {
                            const highestRoll = Math.max(
                                ...activePlayers.map(player =>
                                    Number(player.opening_roll)
                                )
                            );
                            const tiedPlayers = activePlayers.filter(
                                player =>
                                    Number(player.opening_roll) === highestRoll
                            );

                            if (tiedPlayers.length === 1) {
                                const winner = tiedPlayers[0];
                                const turnResult = await query(
                                    `UPDATE Game
                                     SET current_player_id = ?
                                     WHERE game_id = ?
                                       AND current_player_id IS NULL
                                       AND roll_for_first_turn = 1
                                       AND game_status = 'in_progress'`,
                                    [winner.player_id, gameId]
                                );

                                if (turnResult.affectedRows !== 1) {
                                    rejectRequest(
                                        409,
                                        'The starting player was already selected.'
                                    );
                                }

                                winnerPlayerId = Number(winner.player_id);
                                message =
                                    `${winner.player_name} rolled a ${dice.die1} and a ` +
                                    `${dice.die2} (${dice.total}) and goes first!`;
                            } else {
                                const tiedIds = new Set(
                                    tiedPlayers.map(player =>
                                        Number(player.player_id)
                                    )
                                );

                                for (const player of activePlayers) {
                                    if (!tiedIds.has(Number(player.player_id))) {
                                        await query(
                                            `UPDATE Player
                                             SET opening_roll_active = 0
                                             WHERE player_id = ? AND game_id = ?`,
                                            [player.player_id, gameId]
                                        );
                                    }
                                }

                                for (const player of tiedPlayers) {
                                    await query(
                                        `UPDATE Player
                                         SET opening_roll = NULL
                                         WHERE player_id = ? AND game_id = ?`,
                                        [player.player_id, gameId]
                                    );
                                }

                                tiedPlayerIds = [...tiedIds];
                                nextPlayerId = Number(tiedPlayers[0].player_id);
                                message =
                                    `There was a tie at ${highestRoll}. ` +
                                    `${tiedPlayers.map(player => player.player_name).join(' and ')} ` +
                                    'will roll again.';
                            }
                        }

                        await new Promise((resolve, reject) => {
                            connection.commit(error => {
                                if (error) reject(error);
                                else resolve();
                            });
                        });
                        connection.release();

                        const responseData = {
                            gameId,
                            message,
                            playerId: Number(nextPlayer.player_id),
                            dice,
                            roundRolls,
                            nextPlayerId,
                            winnerPlayerId,
                            tiedPlayerIds
                        };

                        if (io) {
                            io.to(`game:${gameId}`).emit(
                                'openingRollUpdated',
                                responseData
                            );
                        }

                        sendJson(res, 200, responseData);
                    } catch (error) {
                        connection.rollback(() => {
                            connection.release();

                            const status = error.httpStatus || 500;
                            if (status === 500) {
                                console.error('Opening roll error:', error);
                            }

                            sendJson(res, status, {
                                message: status === 500
                                    ? 'Could not record the opening roll.'
                                    : error.message
                            });
                        });
                    }
                });
            });
        });

        return true;
    }

    // ROLL DICE AND MOVE PLAYER
    if (req.method === 'POST' && route === '/games/roll') {
        const session = getSession(req);

        if (!session) {
            sendJson(res, 401, {
                message: 'Please log in before rolling.'
            });
            return true;
        }

        readJsonBody(req, res, requestData => {
            const gameId = Number(requestData.gameId);

            if (!Number.isSafeInteger(gameId) || gameId <= 0) {
                sendJson(res, 400, {
                    message: 'Invalid game ID.'
                });
                return;
            }

            db.query(
                `SELECT game_status, current_player_id, double_go_salary,
                        demo_dice_mode, demo_visited_positions
                 FROM Game
                 WHERE game_id = ?`,
                [gameId],
                (gameErr, games) => {
                    if (gameErr) {
                        console.error('Check game status error:', gameErr);
                        sendJson(res, 500, {
                            message: 'Could not check the game status.'
                        });
                        return;
                    }

                    if (
                        games.length === 0 ||
                        games[0].game_status !== 'in_progress'
                    ) {
                        sendJson(res, 409, {
                            message: 'This game has not started or is unavailable.'
                        });
                        return;
                    }

                    db.query(
                        `SELECT player_id, player_name, position, is_in_jail,
                                jail_free_cards, jail_turns, consecutive_doubles,
                                times_jailed,
                                (
                                    SELECT MIN(first_player.player_id)
                                    FROM Player AS first_player
                                    WHERE first_player.game_id = Player.game_id
                                ) AS demo_first_player_id,
                                (
                                    SELECT second_player.player_id
                                    FROM Player AS second_player
                                    WHERE second_player.game_id = Player.game_id
                                    ORDER BY second_player.player_id ASC
                                    LIMIT 1 OFFSET 1
                                ) AS demo_set_owner_player_id,
                                (
                                    SELECT first_player.is_in_jail
                                    FROM Player AS first_player
                                    WHERE first_player.game_id = Player.game_id
                                    ORDER BY first_player.player_id ASC
                                    LIMIT 1
                                ) AS demo_first_player_is_in_jail,
                                (
                                    SELECT first_player.times_jailed
                                    FROM Player AS first_player
                                    WHERE first_player.game_id = Player.game_id
                                    ORDER BY first_player.player_id ASC
                                    LIMIT 1
                                ) AS demo_first_player_times_jailed,
                                (
                                    SELECT first_player.position
                                    FROM Player AS first_player
                                    WHERE first_player.game_id = Player.game_id
                                    ORDER BY first_player.player_id ASC
                                    LIMIT 1
                                ) AS demo_first_player_position,
                                (
                                    SELECT COUNT(*)
                                    FROM Property AS red_property
                                    WHERE red_property.color_group = (
                                        SELECT anchor.color_group
                                        FROM Property AS anchor
                                        WHERE anchor.board_position = 26
                                    )
                                ) AS demo_red_property_count,
                                (
                                    SELECT COUNT(*)
                                    FROM Player_Property AS red_ownership
                                    JOIN Property AS red_property
                                      ON red_property.property_id =
                                         red_ownership.property_id
                                    WHERE red_ownership.player_id = (
                                        SELECT second_player.player_id
                                        FROM Player AS second_player
                                        WHERE second_player.game_id = Player.game_id
                                        ORDER BY second_player.player_id ASC
                                        LIMIT 1 OFFSET 1
                                    )
                                      AND red_property.color_group = (
                                          SELECT anchor.color_group
                                          FROM Property AS anchor
                                          WHERE anchor.board_position = 26
                                      )
                                ) AS demo_red_owned_count,
                                (
                                    SELECT COUNT(*)
                                    FROM Player_Property AS red_building
                                    JOIN Property AS red_property
                                      ON red_property.property_id =
                                         red_building.property_id
                                    WHERE red_building.player_id = (
                                        SELECT second_player.player_id
                                        FROM Player AS second_player
                                        WHERE second_player.game_id = Player.game_id
                                        ORDER BY second_player.player_id ASC
                                        LIMIT 1 OFFSET 1
                                    )
                                      AND red_property.color_group = (
                                          SELECT anchor.color_group
                                          FROM Property AS anchor
                                          WHERE anchor.board_position = 26
                                      )
                                      AND (
                                          red_building.houses > 0 OR
                                          red_building.hotels > 0
                                      )
                                      AND red_building.mortgaged = 0
                                ) AS demo_red_built_count,
                                (
                                    SELECT COUNT(*)
                                    FROM Pending_Debt AS debt
                                    WHERE debt.game_id = Player.game_id
                                      AND debt.debtor_player_id = Player.player_id
                                ) AS pending_debt_count
                         FROM Player
                         WHERE game_id = ?
                           AND user_id = ?
                           AND (
                               NOT EXISTS (
                                   SELECT 1 FROM Game
                                   WHERE Game.game_id = Player.game_id
                                     AND Game.game_mode = 'local'
                               )
                               OR player_id = (
                                   SELECT current_player_id FROM Game
                                   WHERE Game.game_id = Player.game_id
                               )
                           )`,
                        [gameId, session.userId],
                        (playerErr, players) => {
                            if (playerErr) {
                                console.error(
                                    'Find rolling player error:',
                                    playerErr
                                );
                                sendJson(res, 500, {
                                    message: 'Could not find your player.'
                                });
                                return;
                            }

                            if (players.length === 0) {
                                sendJson(res, 403, {
                                    message: 'You are not in this game.'
                                });
                                return;
                            }

                            const player = players[0];

                            if (
                                Number(games[0].current_player_id) !==
                                Number(player.player_id)
                            ) {
                                sendJson(res, 409, {
                                    message: 'It is not your turn.'
                                });
                                return;
                            }

                            if (Number(player.pending_debt_count) > 0) {
                                sendJson(res, 409, {
                                    message:
                                        'Pay or resolve your pending debts before rolling again.'
                                });
                                return;
                            }

                            let dice;
                            let newPosition;
                            let diceLandingPosition = null;
                            let chanceCard = null;
                            let cardDeckName = null;
                            let passedGo = false;
                            let sendToJail = false;
                            let releaseFromJail = false;
                            let jailBailRequired = false;

                            const wasInJail = Number(player.is_in_jail) === 1;
                            const demoDiceEnabled =
                                Number(games[0].demo_dice_mode) === 1;
                            const isDemoFirstPlayer =
                                demoDiceEnabled &&
                                Number(player.player_id) ===
                                    Number(player.demo_first_player_id);
                            const isDemoSetOwner =
                                demoDiceEnabled &&
                                Number(player.player_id) ===
                                    Number(player.demo_set_owner_player_id);
                            const demoRedPropertyCount = Number(
                                player.demo_red_property_count
                            );
                            const demoRedSetReady =
                                demoRedPropertyCount > 0 &&
                                Number(player.demo_red_owned_count) ===
                                    demoRedPropertyCount &&
                                Number(player.demo_red_built_count) ===
                                    demoRedPropertyCount;
                            const demoJailShowcaseActive =
                                demoDiceEnabled &&
                                Number(player.demo_first_player_times_jailed) === 1 &&
                                (
                                    Number(
                                        player.demo_first_player_is_in_jail
                                    ) === 1 ||
                                    Number(
                                        player.demo_first_player_position
                                    ) === 20
                                );
                            let rolledDoubles = false;
                            let consecutiveDoubles = 0;
                            let thirdConsecutiveDouble = false;

                            try {
                                dice = demoDiceEnabled
                                    ? rollDemoDice(
                                        Number(player.position),
                                        games[0].demo_visited_positions
                                    )
                                    : rollDice();

                                if (
                                    isDemoFirstPlayer
                                ) {
                                    const demoRollIndex = Number(
                                        player.consecutive_doubles
                                    );
                                    const showcaseRolls = [
                                        [2, 2],
                                        [3, 3],
                                        [4, 4]
                                    ];
                                    let showcaseDice = null;

                                    if (
                                        !wasInJail &&
                                        Number(player.times_jailed) === 0 &&
                                        demoRollIndex >= 0 &&
                                        demoRollIndex < showcaseRolls.length
                                    ) {
                                        showcaseDice =
                                            showcaseRolls[demoRollIndex];
                                    } else if (
                                        wasInJail &&
                                        Number(player.times_jailed) === 1
                                    ) {
                                        showcaseDice = [5, 5];
                                    } else if (
                                        !wasInJail &&
                                        Number(player.times_jailed) === 1 &&
                                        demoRedSetReady &&
                                        Number(player.position) === 20
                                    ) {
                                        // Leave Jail at Free Parking, then land
                                        // on the developed red set next turn.
                                        showcaseDice = [1, 5];
                                    } else if (
                                        !wasInJail &&
                                        Number(player.times_jailed) === 1 &&
                                        !demoRedSetReady
                                    ) {
                                        dice = rollDemoDiceWithoutJail(
                                            Number(player.position),
                                            games[0].demo_visited_positions,
                                            false,
                                            [26, 27, 29]
                                        );
                                    } else if (
                                        !wasInJail &&
                                        Number(player.times_jailed) === 1 &&
                                        demoRedSetReady
                                    ) {
                                        const distanceToFreeParking =
                                            (20 - Number(player.position) + 40) % 40;
                                        const diceForDistance = {
                                            3: [1, 2],
                                            4: [1, 3],
                                            5: [1, 4],
                                            6: [1, 5],
                                            7: [1, 6],
                                            8: [2, 6],
                                            9: [3, 6],
                                            10: [4, 6],
                                            11: [5, 6]
                                        };
                                        showcaseDice =
                                            diceForDistance[distanceToFreeParking] ||
                                            null;
                                        if (!showcaseDice) {
                                            dice = rollDemoDiceWithoutJail(
                                                Number(player.position),
                                                games[0].demo_visited_positions,
                                                false,
                                                [26, 27, 29]
                                            );
                                        }
                                    }

                                    if (showcaseDice) {
                                        dice = {
                                            die1: showcaseDice[0],
                                            die2: showcaseDice[1],
                                            total:
                                                showcaseDice[0] +
                                                showcaseDice[1]
                                        };
                                    }
                                }
                                if (
                                    isDemoSetOwner &&
                                    Number(player.demo_first_player_times_jailed) === 1
                                ) {
                                    const currentPosition = Number(player.position);
                                    const redOwnedCount = Number(
                                        player.demo_red_owned_count
                                    );
                                    let ownerShowcaseDice = null;

                                    if (
                                        demoRedSetReady &&
                                        Number(player.demo_first_player_is_in_jail) === 0 &&
                                        Number(player.demo_first_player_position) === 20
                                    ) {
                                        ownerShowcaseDice = [1, 2];
                                    } else if (redOwnedCount === 0) {
                                        if (currentPosition === 0) {
                                            ownerShowcaseDice = [5, 5];
                                        } else if (currentPosition === 10) {
                                            ownerShowcaseDice = [4, 6];
                                        } else if (currentPosition === 20) {
                                            ownerShowcaseDice = [3, 4];
                                        }
                                    } else if (redOwnedCount === 1) {
                                        if (currentPosition === 27) {
                                            ownerShowcaseDice = [1, 1];
                                        } else if (currentPosition === 29) {
                                            ownerShowcaseDice = [5, 6];
                                        }
                                    } else if (redOwnedCount === 2) {
                                        if (currentPosition === 0) {
                                            ownerShowcaseDice = [5, 5];
                                        } else if (currentPosition === 10) {
                                            ownerShowcaseDice = [2, 6];
                                        } else if (currentPosition === 18) {
                                            ownerShowcaseDice = [2, 6];
                                        }
                                    }

                                    if (ownerShowcaseDice) {
                                        dice = {
                                            die1: ownerShowcaseDice[0],
                                            die2: ownerShowcaseDice[1],
                                            total:
                                                ownerShowcaseDice[0] +
                                                ownerShowcaseDice[1]
                                        };
                                    }
                                }
                                const demoRollTarget =
                                    (Number(player.position) + dice.total) % 40;
                                const wouldSendAnotherPlayerToJail =
                                    !isDemoFirstPlayer &&
                                    (
                                        DEMO_DICE_JAIL_UNSAFE_SPACES.has(
                                            demoRollTarget
                                        ) ||
                                        (
                                            Number(
                                                player.consecutive_doubles
                                            ) >= 2 &&
                                            dice.die1 === dice.die2
                                        )
                                    );
                                if (
                                    demoJailShowcaseActive &&
                                    !wasInJail &&
                                    wouldSendAnotherPlayerToJail
                                ) {
                                    dice = rollDemoDiceWithoutJail(
                                        Number(player.position),
                                        games[0].demo_visited_positions,
                                        Number(player.consecutive_doubles) >= 2
                                    );
                                }
                                const isDoubles = dice.die1 === dice.die2;

                                if (!wasInJail && isDoubles) {
                                    consecutiveDoubles =
                                        Number(player.consecutive_doubles) + 1;
                                    thirdConsecutiveDouble = consecutiveDoubles >= 3;
                                    rolledDoubles = !thirdConsecutiveDouble;
                                }

                                if (Number(player.is_in_jail) === 1) {
                                    if (dice.die1 === dice.die2) {
                                        releaseFromJail = true;
                                    } else {
                                        const currentJailTurns = Number(
                                            player.jail_turns
                                        );

                                        if (currentJailTurns >= 2) {
                                            releaseFromJail = true;
                                            jailBailRequired = true;
                                        } else {
                                            db.query(
                                                `UPDATE Player AS p
                                                 JOIN Game AS g
                                                   ON g.game_id = p.game_id
                                                 SET p.jail_turns = p.jail_turns + 1,
                                                     g.turn_has_rolled = 1
                                                 WHERE p.player_id = ?
                                                   AND p.game_id = ?
                                                   AND p.is_in_jail = 1
                                                   AND p.is_bankrupt = 0
                                                   AND g.current_player_id = p.player_id
                                                   AND g.game_status = 'in_progress'`,
                                                [player.player_id, gameId],
                                                (jailErr, result) => {
                                                    if (
                                                        jailErr ||
                                                        result.affectedRows < 1
                                                    ) {
                                                        console.error(
                                                            'Update Jail turn error:',
                                                            jailErr
                                                        );
                                                        sendJson(res, 500, {
                                                            message:
                                                                'Could not update your Jail turn.'
                                                        });
                                                        return;
                                                    }

                                                    sendJson(res, 200, {
                                                        message:
                                                            'You did not roll doubles and must stay in Jail.',
                                                        dice,
                                                        oldPosition: Number(
                                                            player.position
                                                        ),
                                                        newPosition: Number(
                                                            player.position
                                                        ),
                                                        passedGo: false,
                                                        jailAttempt:
                                                            currentJailTurns + 1
                                                    });
                                                }
                                            );

                                            return;
                                        }
                                    }
                                }
                                newPosition = calculateNewPosition(
                                    Number(player.position),
                                    dice.total
                                );
                                diceLandingPosition = newPosition;
                                const landedOnGoToJail = newPosition === 30;
                                const chanceCardPositions = [7, 22, 36];
                                const communityChestPositions = [2, 17, 33];

                                if (chanceCardPositions.includes(newPosition)) {
                                    cardDeckName = 'Chance';
                                    chanceCard = {
                                        ...chanceCards[
                                            Math.floor(Math.random() * chanceCards.length)
                                        ],
                                        deckName: cardDeckName
                                    };
                                } else if (
                                    communityChestPositions.includes(newPosition)
                                ) {
                                    cardDeckName = 'Community Chest';
                                    chanceCard = {
                                        ...communityChestCards[
                                            Math.floor(
                                                Math.random() * communityChestCards.length
                                            )
                                        ],
                                        deckName: cardDeckName
                                    };
                                }
                                passedGo =
                                    Number(player.position) + dice.total >= 40;

                                if (
                                    chanceCard &&
                                    chanceCard.type === 'move_to'
                                ) {
                                    newPosition = chanceCard.position;

                                    if (chanceCard.collectGo) {
                                        passedGo = true;
                                    }
                                } else if (
                                    chanceCard &&
                                    chanceCard.type === 'move_relative'
                                ) {
                                    const cardStartPosition = newPosition;
                                    newPosition =
                                        (newPosition + chanceCard.spaces + 40) %
                                        40;
                                    if (
                                        chanceCard.spaces > 0 &&
                                        cardStartPosition + chanceCard.spaces >= 40
                                    ) {
                                        passedGo = true;
                                    }
                                } else if (
                                    chanceCard &&
                                    chanceCard.type === 'move_to_nearest'
                                ) {
                                    const destinationPositions = {
                                        railroad: [5, 15, 25, 35],
                                        utility: [12, 28]
                                    };


                                    const targets =
                                        destinationPositions[chanceCard.target];

                                    if (!targets) {
                                        throw new Error(
                                            `Invalid nearest-space ${cardDeckName} card target.`
                                        );
                                    }

                                    const cardStartPosition = newPosition;
                                    newPosition =
                                        targets.find(
                                            position => position > newPosition
                                        ) ?? targets[0];
                                    if (newPosition < cardStartPosition) {
                                        passedGo = true;
                                    }
                                } else if (
                                    chanceCard &&
                                    chanceCard.type === 'go_to_jail'
                                ) {
                                    newPosition = 10;
                                    sendToJail = true;
                                }

                                if (landedOnGoToJail) {
                                    newPosition = 10;
                                    sendToJail = true;
                                }

                                if (thirdConsecutiveDouble) {
                                    newPosition = 10;
                                    passedGo = false;
                                    sendToJail = true;
                                    chanceCard = null;
                                    cardDeckName = null;
                                    consecutiveDoubles = 0;
                                }

                                if (sendToJail) {
                                    rolledDoubles = false;
                                    consecutiveDoubles = 0;
                                }
                            } catch (error) {
                                console.error('Dice roll error:', error);
                                sendJson(res, 500, {
                                    message: 'Could not roll the dice.'
                                });
                                return;
                            }

                            const demoVisitedPositions = new Set(
                                String(games[0].demo_visited_positions || '')
                                    .split(',')
                                    .filter(value => value !== '')
                                    .map(Number)
                            );
                            if (Number(games[0].demo_dice_mode) === 1) {
                                if (Number.isInteger(diceLandingPosition)) {
                                    demoVisitedPositions.add(diceLandingPosition);
                                }
                                if (Number.isInteger(newPosition)) {
                                    demoVisitedPositions.add(newPosition);
                                }
                            }
                            const updatedDemoVisitedPositions =
                                [...demoVisitedPositions].join(',');

                            const updatePlayerPosition = () => db.query(
                                `UPDATE Player AS p
                                 JOIN Game AS g
                                   ON g.game_id = p.game_id
                                 SET p.position = ?,
                                     p.consecutive_doubles = ?,
                                     p.times_jailed = p.times_jailed + ?,
                                     p.is_in_jail = CASE
                                         WHEN ? = 1 THEN 1
                                         WHEN ? = 1 THEN 0
                                         ELSE p.is_in_jail
                                     END,
                                     p.jail_turns = CASE
                                         WHEN ? = 1 OR ? = 1 THEN 0
                                         ELSE p.jail_turns
                                     END,
                                     g.turn_has_rolled = 1,
                                     g.demo_visited_positions = CASE
                                         WHEN g.demo_dice_mode = 1 THEN ?
                                         ELSE g.demo_visited_positions
                                     END
                                 WHERE p.player_id = ?
                                   AND p.game_id = ?
                                   AND g.current_player_id = p.player_id
                                   AND g.game_status = 'in_progress'`,
                                [
                                    newPosition,
                                    consecutiveDoubles,
                                    sendToJail ? 1 : 0,
                                    sendToJail ? 1 : 0,
                                    releaseFromJail ? 1 : 0,
                                    sendToJail ? 1 : 0,
                                    releaseFromJail ? 1 : 0,
                                    updatedDemoVisitedPositions,
                                    player.player_id,
                                    gameId
                                ],
                                updateErr => {
                                    if (updateErr) {
                                        console.error(
                                            'Update player position error:',
                                            updateErr
                                        );
                                        sendJson(res, 500, {
                                            message:
                                                'Could not update your position.'
                                        });
                                        return;
                                    }

                                    const oldPosition = Number(player.position);
                                    const doubleGoSalaryEnabled =
                                        Number(games[0].double_go_salary) === 1;
                                    const goRewardAmount =
                                        doubleGoSalaryEnabled && passedGo ? 400 : 200;

                                    console.log('GO reward check:', {
                                        oldPosition,
                                        newPosition,
                                        passedGo,
                                        doubleGoSalaryEnabled,
                                        goRewardAmount: passedGo
                                            ? goRewardAmount
                                            : 0,
                                        playerId: player.player_id
                                    });

                                    const finishRoll = () => {
                                        payRent(
                                            db,
                                            Number(session.userId),
                                            Number(gameId),
                                            (rentErr, rentResult) => {
                                                if (
                                                    !rentErr &&
                                                    rentResult?.bankruptcy
                                                ) {
                                                    emitPlayerBankrupt(
                                                        io,
                                                        gameId,
                                                        rentResult.bankruptcy
                                                    );
                                                    sendJson(res, 200, {
                                                        message:
                                                            `${rentResult.bankruptcy.playerName} went bankrupt at $0.`,
                                                        dice,
                                                        oldPosition,
                                                        newPosition,
                                                        passedGo,
                                                        bankruptcy:
                                                            rentResult.bankruptcy
                                                    });
                                                    return;
                                                }

                                                if (rentErr) {
                                                    if (
                                                        rentErr.message ===
                                                            'You do not have enough money to pay rent.' &&
                                                        Number.isSafeInteger(
                                                            rentErr.amountOwed
                                                        ) &&
                                                        Number.isSafeInteger(
                                                            rentErr.creditorPlayerId
                                                        )
                                                    ) {
                                                        if (io) {
                                                            io.to(`game:${gameId}`).emit(
                                                                'playerMoved',
                                                                {
                                                                    gameId,
                                                                    playerId:
                                                                        player.player_id,
                                                                    playerName:
                                                                        player.player_name,
                                                                    oldPosition,
                                                                    newPosition,
                                                                    dice,
                                                                    diceTotal:
                                                                        dice.total,
                                                                    sentToJail: sendToJail
                                                                }
                                                            );
                                                        }

                                                        declareBankruptcy(
                                                            db,
                                                            Number(gameId),
                                                            Number(player.player_id),
                                                            rentErr.creditorPlayerId,
                                                            rentErr.amountOwed,
                                                            (
                                                                bankruptcyErr,
                                                                bankruptcy
                                                            ) => {
                                                                if (bankruptcyErr) {
                                                                    if (
                                                                        bankruptcyErr.message ===
                                                                        'The player can cover this debt by liquidating assets.'
                                                                    ) {
                                                                        recordPendingDebt(
                                                                            db,
                                                                            Number(gameId),
                                                                            Number(player.player_id),
                                                                            rentErr.creditorPlayerId,
                                                                            rentErr.amountOwed,
                                                                            'rent',
                                                                            (debtErr, debtResult) => {
                                                                                if (debtErr) {
                                                                                    sendJson(
                                                                                        res,
                                                                                        500,
                                                                                        {
                                                                                            message: debtErr.message,
                                                                                            dice,
                                                                                            oldPosition,
                                                                                            newPosition,
                                                                                            passedGo
                                                                                        }
                                                                                    );
                                                                                    return;
                                                                                }

                                                                                sendJson(
                                                                                    res,
                                                                                    409,
                                                                                    {
                                                                                        message: 'You owe rent. Sell buildings or mortgage properties, then retry the payment.',
                                                                                        pendingDebtId: debtResult.insertId,
                                                                                        dice,
                                                                                        oldPosition,
                                                                                        newPosition,
                                                                                        passedGo
                                                                                    }
                                                                                );
                                                                            }
                                                                        );
                                                                        return;
                                                                    }

                                                                    sendJson(
                                                                        res,
                                                                        500,
                                                                        {
                                                                            message:
                                                                                bankruptcyErr.message,
                                                                            dice,
                                                                            oldPosition,
                                                                            newPosition,
                                                                            passedGo
                                                                        }
                                                                    );
                                                                    return;
                                                                }

                                                                if (io) {
                                                                    io.to(`game:${gameId}`).emit(
                                                                        'playerBankrupt',
                                                                        {
                                                                            gameId,
                                                                            ...bankruptcy
                                                                        }
                                                                    );
                                                                }

                                                                sendJson(res, 200, {
                                                                    message:
                                                                        `${bankruptcy.playerName} went bankrupt owing ` +
                                                                        `$${bankruptcy.unpaidDebt}.`,
                                                                    dice,
                                                                    oldPosition,
                                                                    newPosition,
                                                                    passedGo,
                                                                    bankruptcy
                                                                });
                                                            }
                                                        );
                                                        return;
                                                    }

                                                    if (io) {
                                                        io.to(`game:${gameId}`).emit(
                                                            'playerMoved',
                                                            {
                                                                gameId,
                                                                playerId: player.player_id,
                                                                playerName: player.player_name,
                                                                oldPosition,
                                                                newPosition,
                                                                dice,
                                                                diceTotal: dice.total,
                                                                sentToJail: sendToJail
                                                            }
                                                        );
                                                    }

                                                    sendJson(res, 500, {
                                                        message:
                                                            'Movement succeeded, but rent processing failed.',
                                                        dice,
                                                        oldPosition,
                                                        newPosition,
                                                        passedGo
                                                    });
                                                    return;
                                                }

                                                if (io) {
                                                    io.to(`game:${gameId}`).emit(
                                                        'playerMoved',
                                                        {
                                                            gameId,
                                                            playerId: player.player_id,
                                                            playerName: player.player_name,
                                                            oldPosition,
                                                            newPosition,
                                                            dice,
                                                            diceTotal: dice.total,
                                                            sentToJail: sendToJail
                                                        }
                                                    );
                                                }

                                                if (
                                                    io &&
                                                    rentResult &&
                                                    rentResult.rentPaid
                                                ) {
                                                    io.to(`game:${gameId}`).emit(
                                                        'rentPaid',
                                                        {
                                                            gameId,
                                                            playerId: player.player_id,
                                                            playerName: player.player_name,
                                                            propertyName:
                                                                rentResult.propertyName,
                                                            rent: rentResult.rent,
                                                            ownerPlayerName:
                                                                rentResult.ownerPlayerName
                                                        }
                                                    );
                                                }

                                                const sendRollSuccess = taxPayment => {
                                                    let message = '';

                                                    if (taxPayment) {
                                                        message =
                                                            taxPayment.taxName === 'Income Tax'
                                                                ? `You paid $${taxPayment.amount} in income tax.`
                                                                : `You paid a $${taxPayment.amount} luxury tax.`;
                                                    } else if (
                                                        rentResult &&
                                                        rentResult.rentPaid
                                                    ) {
                                                        message =
                                                            `You paid $${rentResult.rent} ` +
                                                            `rent for ${rentResult.propertyName}.`;
                                                    } else if (sendToJail) {
                                                        message = thirdConsecutiveDouble
                                                            ? 'You rolled doubles three times in a row and were sent to Jail.'
                                                            : 'You landed on Go To Jail and were sent to Jail.';
                                                    } else if (jailBailRequired) {
                                                        message =
                                                            'You paid $50 bail and left Jail.';
                                                    } else if (
                                                        wasInJail &&
                                                        releaseFromJail
                                                    ) {
                                                        message =
                                                            'You rolled doubles and left Jail.';
                                                    } else if (passedGo) {
                                                        message =
                                                            newPosition === 0
                                                                ? `You landed on GO and collected $${goRewardAmount}.`
                                                                : `You passed GO and collected $${goRewardAmount}.`;
                                                    }

                                                    if (
                                                        passedGo &&
                                                        !message.includes('collected $')
                                                    ) {
                                                        const goMessage = newPosition === 0
                                                            ? `You landed on GO and collected $${goRewardAmount}.`
                                                            : `You passed GO and collected $${goRewardAmount}.`;
                                                        message = message
                                                            ? `${message} ${goMessage}`
                                                            : goMessage;
                                                    }

                                                    sendJson(res, 200, {
                                                        message,
                                                        dice,
                                                        rolledDoubles,
                                                        oldPosition,
                                                        newPosition,
                                                        passedGo,
                                                        goRewardAmount:
                                                            passedGo
                                                                ? goRewardAmount
                                                                : 0,
                                                        sentToJail: sendToJail,
                                                        chanceCard,
                                                        cardDeckName,
                                                        jailBailPaid: jailBailRequired,
                                                        rent: rentResult,
                                                        tax: taxPayment || null
                                                    });
                                                };

                                                const taxSpace =
                                                    newPosition === 4
                                                        ? { name: 'Income Tax', amount: 200 }
                                                        : newPosition === 38
                                                            ? { name: 'Luxury Tax', amount: 75 }
                                                            : null;

                                                if (!taxSpace) {
                                                    sendRollSuccess(null);
                                                    return;
                                                }

                                                updatePlayerMoney(
                                                    db,
                                                    Number(player.player_id),
                                                    Number(gameId),
                                                    -taxSpace.amount,
                                                    taxSpace.name,
                                                    (taxErr, moneyResult) => {
                                                        if (
                                                            !taxErr &&
                                                            moneyResult?.bankruptcy
                                                        ) {
                                                            sendZeroBalanceBankruptcy(
                                                                io,
                                                                res,
                                                                sendJson,
                                                                gameId,
                                                                moneyResult.bankruptcy,
                                                                {
                                                                    dice,
                                                                    oldPosition,
                                                                    newPosition,
                                                                    passedGo
                                                                }
                                                            );
                                                            return;
                                                        }

                                                        if (taxErr) {
                                                            if (
                                                                taxErr.message ===
                                                                    'Player not found, bankrupt, or insufficient funds.'
                                                            ) {
                                                                declareBankruptcy(
                                                                    db,
                                                                    Number(gameId),
                                                                    Number(player.player_id),
                                                                    null,
                                                                    taxSpace.amount,
                                                                    (
                                                                        bankruptcyErr,
                                                                        bankruptcy
                                                                    ) => {
                                                                        if (bankruptcyErr) {
                                                                            if (
                                                                                bankruptcyErr.message ===
                                                                                'The player can cover this debt by liquidating assets.'
                                                                            ) {
                                                                                sendPendingDebtResponse(
                                                                                    db,
                                                                                    res,
                                                                                    sendJson,
                                                                                    Number(gameId),
                                                                                    Number(player.player_id),
                                                                                    null,
                                                                                    taxSpace.amount,
                                                                                    taxSpace.name,
                                                                                    {
                                                                                        dice,
                                                                                        oldPosition,
                                                                                        newPosition,
                                                                                        passedGo
                                                                                    }
                                                                                );
                                                                                return;
                                                                            }

                                                                            sendJson(
                                                                                res,
                                                                                500,
                                                                                {
                                                                                    message:
                                                                                        bankruptcyErr.message,
                                                                                    dice,
                                                                                    oldPosition,
                                                                                    newPosition,
                                                                                    passedGo
                                                                                }
                                                                            );
                                                                            return;
                                                                        }

                                                                        if (io) {
                                                                            io.to(`game:${gameId}`).emit(
                                                                                'playerBankrupt',
                                                                                {
                                                                                    gameId,
                                                                                    ...bankruptcy
                                                                                }
                                                                            );
                                                                        }

                                                                        sendJson(res, 200, {
                                                                            message:
                                                                                `${bankruptcy.playerName} went bankrupt owing ` +
                                                                                `$${bankruptcy.unpaidDebt}.`,
                                                                            dice,
                                                                            oldPosition,
                                                                            newPosition,
                                                                            passedGo,
                                                                            bankruptcy
                                                                        });
                                                                    }
                                                                );
                                                                return;
                                                            }

                                                            console.error(
                                                                `${taxSpace.name} payment error:`,
                                                                taxErr
                                                            );
                                                            sendJson(res, 500, {
                                                                message:
                                                                    `Could not process ${taxSpace.name}.`,
                                                                dice,
                                                                oldPosition,
                                                                newPosition,
                                                                passedGo
                                                            });
                                                            return;
                                                        }

                                                        const taxPayment = {
                                                            gameId,
                                                            playerId: player.player_id,
                                                            playerName: player.player_name,
                                                            taxName: taxSpace.name,
                                                            amount: taxSpace.amount
                                                        };

                                                        if (io) {
                                                            io.to(`game:${gameId}`).emit(
                                                                'taxPaid',
                                                                taxPayment
                                                            );
                                                        }

                                                        sendRollSuccess(taxPayment);
                                                    }
                                                );
                                            },
                                            {
                                                chanceCard:
                                                    chanceCard &&
                                                    chanceCard.type ===
                                                        'move_to_nearest'
                                                        ? chanceCard
                                                        : null,
                                                diceTotal: dice.total
                                            }
                                        );
                                    };

                                    const finishRollAfterChanceCard = () => {
                                        if (!chanceCard) {
                                            finishRoll();
                                            return;
                                        }

                                        if (
                                            chanceCard.type ===
                                            'get_out_of_jail_free'
                                        ) {
                                            db.query(
                                                `UPDATE Player
                                                 SET jail_free_cards = jail_free_cards + 1
                                                 WHERE player_id = ?
                                                   AND game_id = ?
                                                   AND is_bankrupt = 0`,
                                                [player.player_id, gameId],
                                                (cardErr, result) => {
                                                    if (
                                                        cardErr ||
                                                        result.affectedRows !== 1
                                                    ) {
                                                        console.error(
                                                            'Save Get Out of Jail Free card error:',
                                                            cardErr
                                                        );
                                                        sendJson(res, 500, {
                                                            message:
                                                                'The Get Out of Jail Free card could not be saved.'
                                                        });
                                                        return;
                                                    }

                                                    finishRoll();
                                                }
                                            );

                                            return;
                                        }

                                        if (
                                            chanceCard.type === 'pay_each_player' ||
                                            chanceCard.type === 'collect_each_player'
                                        ) {
                                            applyPlayerTransferCard(
                                                db,
                                                Number(gameId),
                                                Number(player.player_id),
                                                chanceCard,
                                                transferErr => {
                                                    if (transferErr) {
                                                        if (
                                                            chanceCard.type ===
                                                                'pay_each_player' &&
                                                            Number.isSafeInteger(
                                                                transferErr.amountOwed
                                                            )
                                                        ) {
                                                            declareBankruptcy(
                                                                db,
                                                                Number(gameId),
                                                                Number(
                                                                    player.player_id
                                                                ),
                                                                null,
                                                                transferErr.amountOwed,
                                                                (
                                                                    bankruptcyErr,
                                                                    bankruptcy
                                                                ) => {
                                                                    if (
                                                                        bankruptcyErr
                                                                    ) {
                                                                        if (
                                                                            bankruptcyErr.message ===
                                                                            'The player can cover this debt by liquidating assets.'
                                                                        ) {
                                                                            recordPendingDebtsForPlayers(
                                                                                db,
                                                                                Number(gameId),
                                                                                Number(player.player_id),
                                                                                Number(chanceCard.amount),
                                                                                `${cardDeckName} pay each player`,
                                                                                (debtErr, pendingDebtIds) => {
                                                                                    sendJson(
                                                                                        res,
                                                                                        debtErr ? 500 : 409,
                                                                                        {
                                                                                            message: debtErr
                                                                                                ? debtErr.message
                                                                                                : 'Payment is pending. Sell buildings or mortgage properties, then retry the payment to each player.',
                                                                                            pendingDebtIds,
                                                                                            dice,
                                                                                            oldPosition,
                                                                                            newPosition,
                                                                                            passedGo,
                                                                                            chanceCard,
                                                                                            cardDeckName
                                                                                        }
                                                                                    );
                                                                                }
                                                                            );
                                                                            return;
                                                                        }

                                                                        sendJson(
                                                                            res,
                                                                            500,
                                                                            {
                                                                                message:
                                                                                    bankruptcyErr.message,
                                                                                dice,
                                                                                oldPosition,
                                                                                newPosition,
                                                                                passedGo,
                                                                                chanceCard,
                                                                                cardDeckName
                                                                            }
                                                                        );
                                                                        return;
                                                                    }

                                                                    if (io) {
                                                                        io.to(`game:${gameId}`).emit(
                                                                            'playerBankrupt',
                                                                            {
                                                                                gameId,
                                                                                ...bankruptcy
                                                                            }
                                                                        );
                                                                    }

                                                                    sendJson(res, 200, {
                                                                        message:
                                                                            `${bankruptcy.playerName} went bankrupt; ` +
                                                                            `the bank took their properties and split ` +
                                                                            `their remaining cash among the other players.`,
                                                                        dice,
                                                                        oldPosition,
                                                                        newPosition,
                                                                        passedGo,
                                                                        chanceCard,
                                                                        cardDeckName,
                                                                        bankruptcy
                                                                    });
                                                                },
                                                                {
                                                                    splitCashAmongPlayers: true
                                                                }
                                                            );
                                                            return;
                                                        }

                                                        console.error(
                                                            'Chance player transfer error:',
                                                            transferErr
                                                        );
                                                        sendJson(res, 500, {
                                                            message:
                                                                `Movement succeeded, but the ${cardDeckName} card transfer could not be completed.`
                                                        });
                                                        return;
                                                    }

                                                    finishRoll();
                                                }
                                            );

                                            return;
                                        }

                                        if (chanceCard.type === 'pay_repairs') {
                                            db.query(
                                                `SELECT
                                                     COALESCE(SUM(houses), 0) AS houseCount,
                                                     COALESCE(SUM(hotels), 0) AS hotelCount
                                                 FROM Player_Property
                                                 WHERE player_id = ?`,
                                                [player.player_id],
                                                (repairErr, repairRows) => {
                                                    if (repairErr) {
                                                        console.error(
                                                            'Chance repairs lookup error:',
                                                            repairErr
                                                        );
                                                        sendJson(res, 500, {
                                                            message:
                                                                'Movement succeeded, but repair costs could not be calculated.'
                                                        });
                                                        return;
                                                    }

                                                    const repairCost =
                                                        Number(repairRows[0].houseCount) *
                                                            chanceCard.houseCost +
                                                        Number(repairRows[0].hotelCount) *
                                                            chanceCard.hotelCost;

                                                    if (repairCost === 0) {
                                                        finishRoll();
                                                        return;
                                                    }

                                                    updatePlayerMoney(
                                                        db,
                                                        Number(player.player_id),
                                                        Number(gameId),
                                                        -repairCost,
                                                        `${cardDeckName} Repairs`,
                                                        (repairMoneyErr, moneyResult) => {
                                                            if (
                                                                !repairMoneyErr &&
                                                                moneyResult?.bankruptcy
                                                            ) {
                                                                sendZeroBalanceBankruptcy(
                                                                    io,
                                                                    res,
                                                                    sendJson,
                                                                    gameId,
                                                                    moneyResult.bankruptcy,
                                                                    {
                                                                        dice,
                                                                        oldPosition,
                                                                        newPosition,
                                                                        passedGo,
                                                                        chanceCard,
                                                                        cardDeckName
                                                                    }
                                                                );
                                                                return;
                                                            }

                                                            if (repairMoneyErr) {
                                                                if (
                                                                    repairMoneyErr.message ===
                                                                        'Player not found, bankrupt, or insufficient funds.'
                                                                ) {
                                                                    declareBankruptcy(
                                                                        db,
                                                                        Number(gameId),
                                                                        Number(player.player_id),
                                                                        null,
                                                                        repairCost,
                                                                        (
                                                                            bankruptcyErr,
                                                                            bankruptcy
                                                                        ) => {
                                                                            if (bankruptcyErr) {
                                                                                if (
                                                                                    bankruptcyErr.message ===
                                                                                    'The player can cover this debt by liquidating assets.'
                                                                                ) {
                                                                                    sendPendingDebtResponse(
                                                                                        db,
                                                                                        res,
                                                                                        sendJson,
                                                                                        Number(gameId),
                                                                                        Number(player.player_id),
                                                                                        null,
                                                                                        repairCost,
                                                                                        `${cardDeckName} Repairs`,
                                                                                        {
                                                                                            dice,
                                                                                            oldPosition,
                                                                                            newPosition,
                                                                                            passedGo,
                                                                                            chanceCard,
                                                                                            cardDeckName
                                                                                        }
                                                                                    );
                                                                                    return;
                                                                                }

                                                                                sendJson(
                                                                                    res,
                                                                                    500,
                                                                                    {
                                                                                        message:
                                                                                            bankruptcyErr.message,
                                                                                        dice,
                                                                                        oldPosition,
                                                                                        newPosition,
                                                                                        passedGo,
                                                                                        chanceCard,
                                                                                        cardDeckName
                                                                                    }
                                                                                );
                                                                                return;
                                                                            }

                                                                            if (io) {
                                                                                io.to(`game:${gameId}`).emit(
                                                                                    'playerBankrupt',
                                                                                    {
                                                                                        gameId,
                                                                                        ...bankruptcy
                                                                                    }
                                                                                );
                                                                            }

                                                                            sendJson(res, 200, {
                                                                                message:
                                                                                    `${bankruptcy.playerName} went bankrupt owing ` +
                                                                                    `$${bankruptcy.unpaidDebt}.`,
                                                                                dice,
                                                                                oldPosition,
                                                                                newPosition,
                                                                                passedGo,
                                                                                chanceCard,
                                                                                cardDeckName,
                                                                                bankruptcy
                                                                            });
                                                                        }
                                                                    );
                                                                    return;
                                                                }

                                                                console.error(
                                                                    'Chance repairs payment error:',
                                                                    repairMoneyErr
                                                                );
                                                                sendJson(res, 500, {
                                                                    message:
                                                                        'Movement succeeded, but the repair costs could not be paid.',
                                                                    dice,
                                                                    oldPosition,
                                                                    newPosition,
                                                                    passedGo,
                                                                    chanceCard,
                                                                    cardDeckName
                                                                });
                                                                return;
                                                            }

                                                            finishRoll();
                                                        }
                                                    );
                                                }
                                            );
                                            return;
                                        }

                                        if (
                                            chanceCard.type !== 'collect' &&
                                            chanceCard.type !== 'pay'
                                        ) {
                                            finishRoll();
                                            return;
                                        }

                                        const amount = chanceCard.type === 'collect'
                                            ? chanceCard.amount
                                            : -chanceCard.amount;

                                        updatePlayerMoney(
                                            db,
                                            Number(player.player_id),
                                            Number(gameId),
                                            amount,
                                            `${cardDeckName} Card`,
                                            (chanceErr, moneyResult) => {
                                                if (
                                                    !chanceErr &&
                                                    moneyResult?.bankruptcy
                                                ) {
                                                    sendZeroBalanceBankruptcy(
                                                        io,
                                                        res,
                                                        sendJson,
                                                        gameId,
                                                        moneyResult.bankruptcy,
                                                        {
                                                            dice,
                                                            oldPosition,
                                                            newPosition,
                                                            passedGo,
                                                            chanceCard,
                                                            cardDeckName
                                                        }
                                                    );
                                                    return;
                                                }

                                                if (chanceErr) {
                                                    if (
                                                        chanceCard.type === 'pay' &&
                                                        chanceErr.message ===
                                                            'Player not found, bankrupt, or insufficient funds.'
                                                    ) {
                                                        declareBankruptcy(
                                                            db,
                                                            Number(gameId),
                                                            Number(player.player_id),
                                                            null,
                                                            Number(chanceCard.amount),
                                                            (
                                                                bankruptcyErr,
                                                                bankruptcy
                                                            ) => {
                                                                if (bankruptcyErr) {
                                                                    if (
                                                                        bankruptcyErr.message ===
                                                                        'The player can cover this debt by liquidating assets.'
                                                                    ) {
                                                                        sendPendingDebtResponse(
                                                                            db,
                                                                            res,
                                                                            sendJson,
                                                                            Number(gameId),
                                                                            Number(player.player_id),
                                                                            null,
                                                                            Number(chanceCard.amount),
                                                                            `${cardDeckName} card`,
                                                                            {
                                                                                dice,
                                                                                oldPosition,
                                                                                newPosition,
                                                                                passedGo,
                                                                                chanceCard,
                                                                                cardDeckName
                                                                            }
                                                                        );
                                                                        return;
                                                                    }

                                                                    sendJson(
                                                                        res,
                                                                        500,
                                                                        {
                                                                            message:
                                                                                bankruptcyErr.message,
                                                                            dice,
                                                                            oldPosition,
                                                                            newPosition,
                                                                            passedGo,
                                                                            chanceCard,
                                                                            cardDeckName
                                                                        }
                                                                    );
                                                                    return;
                                                                }

                                                                if (io) {
                                                                    io.to(`game:${gameId}`).emit(
                                                                        'playerBankrupt',
                                                                        {
                                                                            gameId,
                                                                            ...bankruptcy
                                                                        }
                                                                    );
                                                                }

                                                                sendJson(res, 200, {
                                                                    message:
                                                                        `${bankruptcy.playerName} went bankrupt owing ` +
                                                                        `$${bankruptcy.unpaidDebt}.`,
                                                                    dice,
                                                                    oldPosition,
                                                                    newPosition,
                                                                    passedGo,
                                                                    chanceCard,
                                                                    cardDeckName,
                                                                    bankruptcy
                                                                });
                                                            }
                                                        );
                                                        return;
                                                    }
                                                    console.error(
                                                        'Chance card money update error:',
                                                        chanceErr
                                                    );
                                                    sendJson(res, 500, {
                                                        message:
                                                            `Movement succeeded, but the ${cardDeckName} card could not be applied.`
                                                    });
                                                    return;
                                                }

                                                finishRoll();
                                            }
                                        );
                                    };

                                    if (passedGo) {
                                        updatePlayerMoney(
                                            db,
                                            Number(player.player_id),
                                            Number(gameId),
                                            goRewardAmount,
                                            'GO Reward',
                                            moneyErr => {
                                                if (moneyErr) {
                                                    console.error(
                                                        'GO reward error:',
                                                        moneyErr
                                                    );
                                                    sendJson(res, 500, {
                                                        message:
                                                            'Movement succeeded, but the GO reward failed.'
                                                    });
                                                    return;
                                                }

                                                finishRollAfterChanceCard();
                                            }
                                        );
                                    } else {
                                        finishRollAfterChanceCard();
                                    }
                                }
                            );

                            if (jailBailRequired) {
                                updatePlayerMoney(
                                    db,
                                    Number(player.player_id),
                                    Number(gameId),
                                    -50,
                                    'Jail Bail',
                                    (bailErr, moneyResult) => {
                                        if (
                                            !bailErr &&
                                            moneyResult?.bankruptcy
                                        ) {
                                            sendZeroBalanceBankruptcy(
                                                io,
                                                res,
                                                sendJson,
                                                gameId,
                                                moneyResult.bankruptcy,
                                                {
                                                    dice,
                                                    oldPosition,
                                                    newPosition,
                                                    passedGo
                                                }
                                            );
                                            return;
                                        }

                                        if (bailErr) {
                                            if (
                                                bailErr.message ===
                                                'Player not found, bankrupt, or insufficient funds.'
                                            ) {
                                                declareBankruptcy(
                                                    db,
                                                    Number(gameId),
                                                    Number(player.player_id),
                                                    null,
                                                    50,
                                                    (
                                                        bankruptcyErr,
                                                        bankruptcy
                                                    ) => {
                                                        if (bankruptcyErr) {
                                                            if (
                                                                bankruptcyErr.message ===
                                                                'The player can cover this debt by liquidating assets.'
                                                            ) {
                                                                sendPendingDebtResponse(
                                                                    db,
                                                                    res,
                                                                    sendJson,
                                                                    Number(gameId),
                                                                    Number(player.player_id),
                                                                    null,
                                                                    50,
                                                                    'Jail Bail',
                                                                    {
                                                                        dice,
                                                                        oldPosition,
                                                                        newPosition,
                                                                        passedGo
                                                                    }
                                                                );
                                                                return;
                                                            }

                                                            sendJson(
                                                                res,
                                                                500,
                                                                {
                                                                    message:
                                                                        bankruptcyErr.message,
                                                                    dice,
                                                                    oldPosition,
                                                                    newPosition,
                                                                    passedGo
                                                                }
                                                            );
                                                            return;
                                                        }

                                                        if (io) {
                                                            io.to(`game:${gameId}`).emit(
                                                                'playerBankrupt',
                                                                {
                                                                    gameId,
                                                                    ...bankruptcy
                                                                }
                                                            );
                                                        }

                                                        sendJson(res, 200, {
                                                            message:
                                                                `${bankruptcy.playerName} went bankrupt owing ` +
                                                                `$${bankruptcy.unpaidDebt}.`,
                                                            dice,
                                                            oldPosition,
                                                            newPosition,
                                                            passedGo,
                                                            bankruptcy
                                                        });
                                                    }
                                                );
                                                return;
                                            }

                                            console.error(
                                                'Jail bail payment error:',
                                                bailErr
                                            );
                                            sendJson(res, 500, {
                                                message:
                                                    'The Jail bail payment could not be completed.',
                                                dice,
                                                oldPosition,
                                                newPosition,
                                                passedGo
                                            });
                                            return;
                                        }

                                        updatePlayerPosition();
                                    }
                                );
                            } else {
                                updatePlayerPosition();
                            }
                        }
                    );
                }
            );
        });

        return true;
    }

    return false;
}

module.exports = handleGameMovementRequest;
