ALTER TABLE `onlineopoly`.`Game`
ADD COLUMN `game_code` CHAR(8) NULL DEFAULT NULL AFTER `game_id`;

CREATE UNIQUE INDEX `game_code_UNIQUE`
ON `onlineopoly`.`Game` (`game_code` ASC);
