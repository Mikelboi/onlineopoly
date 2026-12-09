ALTER TABLE `onlineopoly`.`Game`
ADD COLUMN `demo_dice_mode` TINYINT(1) NOT NULL DEFAULT 0,
ADD COLUMN `demo_visited_positions` VARCHAR(119) NOT NULL DEFAULT '';
