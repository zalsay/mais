Pod::Spec.new do |spec|
  spec.name = 'MaisNative'
  spec.version = '0.1.0'
  spec.summary = 'Mais native iOS client'
  spec.homepage = 'https://github.com/zalsay/mais'
  spec.license = { :type => 'UNLICENSED' }
  spec.author = 'Mais'
  spec.platform = :ios, '16.4'
  spec.source = { :git => 'https://github.com/zalsay/mais.git' }
  spec.source_files = '**/*.swift'
  spec.resource_bundles = { 'MaisNativeAssets' => ['Resources/MaisMark.png'] }
  spec.static_framework = true
  spec.dependency 'ExpoModulesCore'
end
