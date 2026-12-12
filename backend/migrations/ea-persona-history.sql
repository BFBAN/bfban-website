ALTER TABLE `name_logs`
    ADD INDEX `originPersonaId` (`originPersonaId`),
    ALGORITHM=INPLACE,
    LOCK=NONE;
