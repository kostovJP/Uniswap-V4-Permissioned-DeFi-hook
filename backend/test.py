from eth_account import Account

acct = Account.create()
print(acct.address)  # goes into the hook's constructor
print(acct.key.hex())  # secret: save it in backend/.env only
