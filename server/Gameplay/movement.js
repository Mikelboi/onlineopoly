const BOARD_SIZE = 40;
const GO_POSITION = 0;

function rollDice() {
    const die1 = Math.floor(Math.random() * 6) + 1;
    const die2 = Math.floor(Math.random() * 6) + 1;

    return {
        die1,
        die2,
        total: die1 + die2
    };
}

function rollDemoDice(currentPosition, visitedPositions = []) {
    const visited = new Set(
        String(visitedPositions)
            .split(',')
            .filter(value => value !== '')
            .map(Number)
    );
    const diceForTotal = {
        2: [[1, 1]],
        3: [[1, 2], [2, 1]],
        4: [[1, 3], [3, 1]],
        5: [[1, 4], [2, 3], [3, 2], [4, 1]],
        6: [[1, 5], [2, 4], [4, 2], [5, 1]],
        7: [[1, 6], [2, 5], [3, 4], [4, 3], [5, 2], [6, 1]],
        8: [[2, 6], [3, 5], [5, 3], [6, 2]],
        9: [[3, 6], [4, 5], [5, 4], [6, 3]],
        10: [[4, 6], [6, 4]],
        11: [[5, 6], [6, 5]],
        12: [[6, 6]]
    };
    const ordinaryTotals = [3, 4, 5, 6, 7, 8, 9, 10, 11];

    if (visited.size >= BOARD_SIZE) {
        return rollDice();
    }

    let availableTotals = ordinaryTotals.filter(total => {
        const targetPosition = (currentPosition + total) % BOARD_SIZE;
        return !visited.has(targetPosition);
    });

    if (availableTotals.length === 0) {
        availableTotals = [2, 12].filter(total => {
            const targetPosition = (currentPosition + total) % BOARD_SIZE;
            return !visited.has(targetPosition);
        });
    }

    if (availableTotals.length === 0) {
        availableTotals = ordinaryTotals;
    }

    const total = availableTotals[
        Math.floor(Math.random() * availableTotals.length)
    ];
    const diceOptions = diceForTotal[total];
    const [die1, die2] = diceOptions[
        Math.floor(Math.random() * diceOptions.length)
    ];

    return { die1, die2, total };
}

function calculateNewPosition(currentPosition, diceTotal) {
    if (
        !Number.isInteger(currentPosition) ||
        currentPosition < 0 ||
        currentPosition >= BOARD_SIZE
    ) {
        throw new Error('Invalid player position.');
    }

    if (
        !Number.isInteger(diceTotal) ||
        diceTotal < 2 ||
        diceTotal > 12
    ) {
        throw new Error('Invalid dice total.');
    }

    return (currentPosition + diceTotal) % BOARD_SIZE;
}

module.exports = {
    BOARD_SIZE,
    GO_POSITION,
    rollDice,
    rollDemoDice,
    calculateNewPosition
};
