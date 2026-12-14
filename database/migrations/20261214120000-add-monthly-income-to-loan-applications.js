"use strict";

/**
 * Adds the applicant's self-reported monthly net (take-home) income.
 *
 * Nullable because applications submitted before this field existed have no
 * value; new submissions always provide one (enforced by the DTO).
 */
module.exports = {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn("loan_applications", "monthly_income", {
      type: Sequelize.DECIMAL(12, 2),
      allowNull: true,
    });
  },

  async down(queryInterface) {
    await queryInterface.removeColumn("loan_applications", "monthly_income");
  },
};
