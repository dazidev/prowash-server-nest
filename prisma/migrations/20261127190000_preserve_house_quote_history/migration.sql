ALTER TABLE "package_orders"
DROP CONSTRAINT "package_orders_houseId_fkey",
ADD CONSTRAINT "package_orders_houseId_fkey"
FOREIGN KEY ("houseId") REFERENCES "user_houses"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
