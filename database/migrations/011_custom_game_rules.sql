ALTER TABLE `onlineopoly`.`Game`
  ADD COLUMN `double_go_salary` TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN `roll_for_first_turn` TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN `use_host_board_theme` TINYINT(1) NOT NULL DEFAULT 1,
  ADD COLUMN `board_theme` VARCHAR(24) NOT NULL DEFAULT 'classic';

ALTER TABLE `onlineopoly`.`Player`
  ADD COLUMN `opening_roll` TINYINT UNSIGNED NULL DEFAULT NULL;