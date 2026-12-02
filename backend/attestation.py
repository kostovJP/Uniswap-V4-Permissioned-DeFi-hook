from eth_abi import encode
from eth_account import Account
from eth_account.messages import encode_defunct
from web3 import Web3


def build_hook_data(signer_pk, user, expires_at, chain_id, hook_address):
    user = Web3.to_checksum_address(user)
    hook_address = Web3.to_checksum_address(hook_address)

    # matches: keccak256(abi.encode(user, expiresAt, block.chainid, address(this)))
    digest = Web3.keccak(
        encode(
            ["address", "uint256", "uint256", "address"],
            [user, expires_at, chain_id, hook_address],
        )
    )

    # matches: MessageHashUtils.toEthSignedMessageHash(digest)
    signed = Account.sign_message(
        encode_defunct(primitive=digest), private_key=signer_pk
    )

    # matches: abi.decode(hookData, (address, uint256, bytes))
    return encode(["address", "uint256", "bytes"], [user, expires_at, signed.signature])


if __name__ == "__main__":
    pk = (0xA11CE).to_bytes(32, "big")  # same key as the Foundry test
    data = build_hook_data(
        pk,
        "0x7FA9385bE102ac3EAc297483Dd6233D62b3e1496",  # test contract address from your trace
        4102444800,  # year 2100
        31337,  # Foundry's default chain ID
        "0x4444000000000000000000000000000000000080",  # hook address from your trace
    )
    print("0x" + data.hex())
