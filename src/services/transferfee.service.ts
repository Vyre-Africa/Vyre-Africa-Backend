

type Network = 'ETHEREUM' | 'POLYGON' | 'ARBITRUM' | 'OPTIMISM' | 'BASE' | 'BSC' | 'TRON' | 'SOLANA';

interface NetworkConfig {
  base: number;
  max: number;
  minWithdrawal: number;
  description: string;
}

class TransferfeeService {
  /**
   * `gasBuffer = 1.5` and `serviceFee = 0.50` used to sit here, documented as
   * a 50% gas buffer and a service fee. Neither was ever read: calculateFee
   * returns `base` and stops. They are removed rather than kept, because a
   * field that describes a charge the system does not make will eventually be
   * believed by someone pricing a withdrawal.
   *
   * `max` is a real cap and stays, though with every `base` at 0.10 it never
   * binds today.
   */

   // Network-specific base fees in USD
  private networkBaseFees: Record<Network, NetworkConfig> = {
    'ETHEREUM': { 
      base: 0.1, 
      max: 15,
      minWithdrawal: 2,
      description: "High gas network"
    },
    'POLYGON': { 
      base: 0.1, 
      max: 1,
      minWithdrawal: 2,
      description: "Low cost network"
    },
    'ARBITRUM': { 
      base: 0.1, 
      max: 3,
      minWithdrawal: 2,
      description: "Optimistic rollup"
    },
    'OPTIMISM': { 
      base: 0.1, 
      max: 3,
      minWithdrawal: 2,
      description: "Optimistic rollup"
    },
    'BASE': { 
      base: 0.1, 
      max: 2,
      minWithdrawal: 2,
      description: "Coinbase L2"
    },
    'BSC': { 
      base: 0.1, 
      max: 1.5,
      minWithdrawal: 2,
      description: "Binance chain"
    },
    'TRON': { 
      base: 0.1, 
      max: 2,
      minWithdrawal: 2,
      description: "Energy-based fees"
    },
    'SOLANA': { 
      base: 0.1, 
      max: 0.5,
      minWithdrawal: 1,
      description: "fees"
    }
  };


  calculateFee(network: Network): number {
    // Validate network exists
    if (!this.networkBaseFees[network]) {
      throw new Error(`Unsupported network: ${network}`);
    }
    
    const networkConfig = this.networkBaseFees[network];
    const calculatedFee = networkConfig.base
    
    // Return the smaller of calculated fee or maximum allowed fee
    return Math.min(calculatedFee, networkConfig.max);
  }

  // Get minimum withdrawal amount for a network
  getMinimumWithdrawal(network: Network): number {
    if (!this.networkBaseFees[network]) {
      throw new Error(`Unsupported network: ${network}`);
    }
    return this.networkBaseFees[network].minWithdrawal;
  }

  // Check if withdrawal amount is sufficient
  isValidWithdrawal(network: Network, amount: number): boolean {
    return amount >= this.getMinimumWithdrawal(network);
  }
      
    
}

export default new TransferfeeService()